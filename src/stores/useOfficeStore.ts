import { create } from 'zustand';
import {
  executeAgentTaskStep,
  decomposeMissionWithPM,
  fetchAvailableModels,
  pickLiveModelForRole,
} from '../lib/aiClient';
import {
  Agent,
  AgentStatus,
  IdleActivity,
  AgentLocation,
  EventType,
  Mission,
  OfficeEvent,
  Task,
  TaskStatus,
  WorkforceStats,
} from '../types/office';
import { INITIAL_AGENTS } from '../data/initialData';

const STANDBY_AGENTS: Agent[] = INITIAL_AGENTS.map((a) => ({
  ...a,
  status: 'idle',
  idleActivity: 'standby',
  locationState: 'at_desk',
  currentTask: null,
  currentThought: 'Standby — menunggu misi baru',
  currentAction: 'Standby di meja kerja',
  recentOutputs: [],
  metrics: {
    ...a.metrics,
    tasksCompleted: 0,
    tokensGenerated: 0,
    toolCallsCount: 0,
  },
}));

const STANDBY_MISSION: Mission = {
  id: 'mission-standby',
  title: 'Standby — Ready for Mission',
  description: 'Kirim misi dari AGY Chat (MCP) atau tombol + Misi di dashboard.',
  status: 'planning',
  progress: 0,
  startTime: Date.now(),
  estimatedTotalSeconds: 0,
  tasksCompleted: 0,
  tasksTotal: 0,
  targetBranch: 'main',
};

export type CameraPreset = 'isometric' | 'topdown' | 'front' | 'agent' | 'free';

interface OfficeState {
  // Core Entities
  agents: Agent[];
  tasks: Task[];
  events: OfficeEvent[];
  mission: Mission;
  missions: Mission[];
  tasksByMission: Record<string, Task[]>;

  // UI Selection & Camera
  selectedAgentId: string | null;
  selectedTaskId: string | null;
  hoveredAgentId: string | null;
  focusedAgentId: string | null;
  cameraPreset: CameraPreset;
  autoRotate: boolean;

  // Simulation Controls
  simulationRunning: boolean;
  simulationSpeed: number; // 0.5, 1, 2
  soundEnabled: boolean;
  eventFilter: 'all' | EventType;
  isCreateTaskModalOpen: boolean;

  // Computed Metrics
  getStats: () => WorkforceStats;

  // Actions
  selectAgent: (agentId: string | null) => void;
  focusAgent: (agentId: string | null) => void;
  selectTask: (taskId: string | null) => void;
  setHoveredAgent: (agentId: string | null) => void;
  setCameraPreset: (preset: CameraPreset) => void;
  toggleAutoRotate: () => void;
  toggleSimulation: (running?: boolean) => void;
  setSimulationSpeed: (speed: number) => void;
  setSoundEnabled: (enabled: boolean) => void;
  setEventFilter: (filter: 'all' | EventType) => void;
  setCreateTaskModalOpen: (open: boolean) => void;

  updateAgent: (agentId: string, updates: Partial<Agent>) => void;
  moveTask: (taskId: string, targetStatus: TaskStatus) => void;
  addTask: (newTask: Partial<Task> & { title: string; description: string }) => void;
  addEvent: (evt: {
    type: EventType;
    message: string;
    agentId?: string;
    taskId?: string;
    taskKey?: string;
    details?: string;
  }) => void;
  clearEvents: () => void;

  // Mission & Decomposing with Product Manager
  createMissionDecomposed: (goal: string, requirements?: string) => Promise<void>;
  switchMission: (missionId: string) => Promise<void>;
  createNewMission: (title: string, description?: string) => void;
  syncMissionsFromBackend: () => Promise<void>;

  // Simulation automation triggers
  stepSimulation: () => void;
  resetSimulation: () => void;
  triggerEscalation: () => void;
  resolveEscalation: () => void;
  injectBugTest: () => void;

  // Real-Time SSE Bridge & Workspace Sync
  isLiveConnected: boolean;
  activeWorkspacePath: string | null;
  recentWorkspaceEdits: Array<{ role: string; path: string; action: string; timestamp: string }>;
  operatorName: string;
  taskComments: Record<string, Array<{ id: string; task_id: string; author: string; message: string; created_at: string }>>;
  setOperatorName: (name: string) => void;
  fetchTaskComments: (taskId: string) => Promise<void>;
  addTaskComment: (taskId: string, message: string) => Promise<void>;
  syncAgentModelsFrom9Router: (forceAll?: boolean) => Promise<number>;
  fetchWorkspace: () => Promise<void>;
  initEventStream: () => () => void;
}

const getFormattedTime = (): string => {
  const d = new Date();
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

// OPT-03: Singleton AudioContext — prevents memory leak from creating a new
// AudioContext per playSound() call. Each leaked context = ~2-5 MB.
let sharedAudioCtx: AudioContext | null = null;

// Play brief web audio synthesized feedback
export const playSound = (type: 'blip' | 'chime' | 'alert' | 'complete') => {
  try {
    if (!sharedAudioCtx) {
      sharedAudioCtx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
    }
    const ctx = sharedAudioCtx;
    if (ctx.state === 'suspended') ctx.resume();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);

    const now = ctx.currentTime;
    if (type === 'blip') {
      osc.frequency.setValueAtTime(600, now);
      osc.frequency.exponentialRampToValueAtTime(880, now + 0.08);
      gain.gain.setValueAtTime(0.06, now);
      gain.gain.linearRampToValueAtTime(0.001, now + 0.08);
      osc.start(now);
      osc.stop(now + 0.08);
    } else if (type === 'chime') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(523.25, now); // C5
      osc.frequency.exponentialRampToValueAtTime(659.25, now + 0.12); // E5
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.linearRampToValueAtTime(0.001, now + 0.25);
      osc.start(now);
      osc.stop(now + 0.25);
    } else if (type === 'alert') {
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(320, now);
      osc.frequency.linearRampToValueAtTime(220, now + 0.2);
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.linearRampToValueAtTime(0.001, now + 0.22);
      osc.start(now);
      osc.stop(now + 0.22);
    } else if (type === 'complete') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(440, now);
      osc.frequency.exponentialRampToValueAtTime(880, now + 0.2);
      gain.gain.setValueAtTime(0.1, now);
      gain.gain.linearRampToValueAtTime(0.001, now + 0.35);
      osc.start(now);
      osc.stop(now + 0.35);
    }
  } catch {
    // AudioContext blocked or not supported
  }
};

export const useOfficeStore = create<OfficeState>((set, get) => ({
  agents: STANDBY_AGENTS,
  tasks: [],
  events: [],
  mission: STANDBY_MISSION,
  missions: [STANDBY_MISSION],
  tasksByMission: { [STANDBY_MISSION.id]: [] },

  selectedAgentId: null,
  selectedTaskId: null,
  hoveredAgentId: null,
  focusedAgentId: null,
  cameraPreset: 'isometric',
  autoRotate: false,

  simulationRunning: true,
  simulationSpeed: 1,
  soundEnabled: false,
  eventFilter: 'all',
  isCreateTaskModalOpen: false,
  isLiveConnected: false,
  activeWorkspacePath: null,
  recentWorkspaceEdits: [],
  operatorName: (typeof window !== 'undefined' && localStorage.getItem('kibi_operator_name')) || 'Operator',
  taskComments: {},

  getStats: () => {
    const { agents, tasks } = get();
    const activeAgents = agents.filter((a) => a.status !== 'idle').length;
    const tasksDone = tasks.filter((t) => t.status === 'done').length;
    const tasksTotal = tasks.length;
    const completedTasksWithTime = tasks.filter((t) => t.status === 'done' && t.elapsedTime > 0);
    const avgTime = completedTasksWithTime.length
      ? Math.round(
          completedTasksWithTime.reduce((acc, t) => acc + t.elapsedTime, 0) /
            completedTasksWithTime.length
        )
      : 225;

    const tokensTotal = agents.reduce((acc, a) => acc + a.metrics.tokensGenerated, 0);
    // Estimated cost: $2.50 per 1M tokens combined prompt/completion
    const cost = Number(((tokensTotal / 1_000_000) * 2.5).toFixed(2));

    return {
      activeAgents,
      totalAgents: agents.length,
      tasksDone,
      tasksTotal,
      successRate: 95.8,
      avgTimeSeconds: avgTime,
      totalCostUsd: Math.max(0.48, cost),
      tokensProcessed: tokensTotal,
    };
  },

  selectAgent: (agentId) => {
    set({ selectedAgentId: agentId });
    if (agentId && get().soundEnabled) playSound('blip');
  },

  focusAgent: (agentId) => {
    set({
      focusedAgentId: agentId,
      cameraPreset: agentId ? 'agent' : 'isometric',
    });
    if (agentId && get().soundEnabled) playSound('blip');
  },

  selectTask: (taskId) => {
    set({ selectedTaskId: taskId });
    if (taskId && get().soundEnabled) playSound('blip');
  },

  setHoveredAgent: (agentId) => {
    set({ hoveredAgentId: agentId });
  },

  setCameraPreset: (preset) => {
    set({
      cameraPreset: preset,
      focusedAgentId: preset === 'agent' ? get().focusedAgentId : null,
    });
  },

  toggleAutoRotate: () => {
    set((s) => ({ autoRotate: !s.autoRotate }));
  },

  toggleSimulation: (running) => {
    set((s) => ({
      simulationRunning: running !== undefined ? running : !s.simulationRunning,
    }));
  },

  setSimulationSpeed: (speed) => {
    set({ simulationSpeed: speed });
  },

  setSoundEnabled: (enabled) => {
    set({ soundEnabled: enabled });
  },

  setEventFilter: (filter) => {
    set({ eventFilter: filter });
  },

  setCreateTaskModalOpen: (open) => {
    set({ isCreateTaskModalOpen: open });
  },

  updateAgent: (agentId, updates) => {
    set((state) => ({
      agents: state.agents.map((ag) => (ag.id === agentId ? { ...ag, ...updates } : ag)),
    }));
  },

  moveTask: (taskId, targetStatus) => {
    const { soundEnabled, addEvent } = get();
    set((state) => {
      const task = state.tasks.find((t) => t.id === taskId);
      if (!task) return state;

      const updatedTasks = state.tasks.map((t) =>
        t.id === taskId
          ? {
              ...t,
              status: targetStatus,
              progress: targetStatus === 'done' ? 100 : t.progress,
            }
          : t
      );

      // Re-calculate mission completion
      const doneCount = updatedTasks.filter((t) => t.status === 'done').length;
      const progressPct = Math.round((doneCount / updatedTasks.length) * 100);

      return {
        tasks: updatedTasks,
        mission: {
          ...state.mission,
          tasksCompleted: doneCount,
          progress: progressPct,
        },
      };
    });

    const task = get().tasks.find((t) => t.id === taskId);
    if (task) {
      addEvent({
        type: targetStatus === 'done' ? 'complete' : 'progress',
        message: `Task ${task.key} moved to ${targetStatus.toUpperCase()}`,
        taskId: task.id,
        taskKey: task.key,
        agentId: task.assignedToAgentId || undefined,
      });
      if (soundEnabled) {
        playSound(targetStatus === 'done' ? 'complete' : 'blip');
      }
    }
  },

  addTask: (newTaskData) => {
    const count = get().tasks.length + 1;
    const taskKey = `TASK-${100 + count}`;
    const newTask: Task = {
      id: `task-${Date.now()}`,
      key: taskKey,
      title: newTaskData.title,
      description: newTaskData.description || 'Autonomous workforce micro-deliverable',
      status: newTaskData.status || 'pending',
      priority: newTaskData.priority || 'medium',
      assignedToAgentId: newTaskData.assignedToAgentId || null,
      model: newTaskData.model || 'DeepSeek-Coder-V2',
      progress: 0,
      startTime: null,
      elapsedTime: 0,
      estimatedTime: newTaskData.estimatedTime || 180,
      tags: newTaskData.tags || ['Feature'],
      artifacts: [],
      subtasks: newTaskData.subtasks || [
        { id: '1', text: 'Analyze requirements', completed: false },
        { id: '2', text: 'Generate implementation', completed: false },
        { id: '3', text: 'Verify tests and edge cases', completed: false },
      ],
    };

    set((state) => ({
      tasks: [newTask, ...state.tasks],
      mission: {
        ...state.mission,
        tasksTotal: state.tasks.length + 1,
      },
    }));

    get().addEvent({
      type: 'start',
      message: `New task ${taskKey} created: "${newTask.title}"`,
      taskId: newTask.id,
      taskKey,
    });
    if (get().soundEnabled) playSound('chime');
  },

  addEvent: (evt) => {
    const newEvent: OfficeEvent = {
      id: `evt-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      timestamp: getFormattedTime(),
      timeMs: Date.now(),
      type: evt.type,
      message: evt.message,
      agentId: evt.agentId,
      taskId: evt.taskId,
      taskKey: evt.taskKey,
      details: evt.details,
    };

    set((state) => ({
      events: [newEvent, ...state.events].slice(0, 80), // keep latest 80 events
    }));
  },

  clearEvents: () => {
    set({ events: [] });
  },

  createMissionDecomposed: async (goal: string, requirements?: string) => {
    const { agents, addEvent, addTask, updateAgent, soundEnabled } = get();
    const pmAgent = agents.find((a) => a.role === 'product_manager') || agents[0];

    // 1. Set Product Manager status into planning
    if (pmAgent) {
      updateAgent(pmAgent.id, {
        status: 'planning',
        locationState: 'at_desk',
        idleActivity: 'standby',
        currentTask: `Analyzing PRD: ${goal.slice(0, 40)}...`,
        currentThought: `[PM] Product Manager mengurai Mission: "${goal}" menjadi sub-task tim teknis...`,
        currentAction: 'Menjalankan inferensi Product Manager AI via 9Router Gateway',
      });
    }

    addEvent({
      type: 'start',
      message: `[PM] ${pmAgent?.name || 'Product Manager'} memulai dekomposisi misi: "${goal}"`,
      agentId: pmAgent?.id,
      details: 'Mengurai PRD menjadi spesifikasi tugas terarah untuk Frontend, Backend, dan Intern.',
    });
    if (soundEnabled) playSound('blip');

    try {
      // 2. Panggil 9Router AI untuk memecah misi
      const result = await decomposeMissionWithPM({
        missionGoal: goal,
        requirements,
        model: pmAgent?.model || 'Architect',
      });

      // 3. Masukkan sub-task ke Kanban & Store. Sub-task tidak dibuat sebagai GitHub Issue.
      result.tasks.forEach((t, idx) => {
        const matchedAgent = agents.find((a) => a.role === t.role);

        addTask({
          title: t.title,
          description: t.description,
          priority: t.priority,
          assignedToAgentId: matchedAgent?.id || null,
          model: matchedAgent?.model || 'Daily',
          estimatedTime: t.estimatedTime || 180,
          tags: t.tags || [t.role.toUpperCase()],
          subtasks: [
            { id: `st-${idx}-1`, text: 'Spesifikasi & kontrak arsitektur', completed: false },
            { id: `st-${idx}-2`, text: 'Implementasi kode solusi', completed: false },
            { id: `st-${idx}-3`, text: 'Validasi testing & code review', completed: false },
          ],
        });
      });

      // Satu issue merepresentasikan permintaan awal; rincian pekerjaan tetap berada di Kanban.
      fetch('/api/backend/intern/github-issue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: goal.trim(),
          body: `## Tujuan\n${goal.trim()}\n\n## Ringkasan\n${result.epicSummary.trim()}${requirements?.trim() ? `\n\n## Persyaratan\n${requirements.trim()}` : ''}`,
          role: 'enhancement',
          assignees: ['Inineo'],
        }),
      })
        .then((r) => r.json())
        .then((res) => {
          if (res.issue_url) {
            addEvent({
              type: 'artifact',
              message: `[GIT] Membuat issue GitHub untuk mission: "${goal}"`,
              details: res.issue_url,
            });
          } else if (res.is_sensitive) {
            console.log('Mission disaring oleh Security Gate (Private):', goal);
          }
        })
        .catch(() => {});

      // 4. Update PM kembali ke idle / monitoring
      if (pmAgent) {
        updateAgent(pmAgent.id, {
          status: 'idle',
          currentThought: `[OK] Berhasil memecah misi menjadi ${result.tasks.length} tiket sprint aktif.`,
          currentAction: 'Memantau eksekusi engineer di dashboard',
        });
      }

      addEvent({
        type: 'complete',
        message: `[OK] [PM DECOMPOSITION COMPLETED]: ${result.tasks.length} tugas baru siap dikerjakan tim!`,
        agentId: pmAgent?.id,
        details: result.epicSummary,
      });
      if (soundEnabled) playSound('complete');
    } catch (err) {
      console.error('Error decomposing mission:', err);
      if (pmAgent) {
        updateAgent(pmAgent.id, {
          status: 'idle',
          currentThought: '[WARN] Gagal menghubungi 9Router, fallback ke manual backlog.',
          currentAction: 'Standby di meja kerja',
        });
      }
      addEvent({
        type: 'error',
        message: 'Gagal memecah misi secara otomatis via 9Router.',
        details: String(err),
      });
    }
  },

  stepSimulation: () => {
    const state = get();
    const { agents, tasks } = state;

    const runningAgents = agents.filter((a) => a.status !== 'idle' && a.status !== 'blocked');
    const idleAgents = agents.filter((a) => a.status === 'idle');
    const blockedAgents = agents.filter((a) => a.status === 'blocked');
    const pendingTasks = tasks.filter((t) => t.status === 'pending');
    const runningTasks = tasks.filter((t) => t.status === 'running');
    const reviewTasks = tasks.filter((t) => t.status === 'review');

    // --- 1. RESOLVE BLOCKED AGENTS AUTONOMOUSLY (PM & Engineering resolution) ---
    if (blockedAgents.length > 0 && Math.random() > 0.4) {
      const blocked = blockedAgents[0];
      get().updateAgent(blocked.id, {
        status: 'coding',
        idleActivity: 'standby',
        locationState: 'at_desk',
        currentThought: '[OK] Schema contract diselaraskan oleh Lead PM & Antigravity. Melanjutkan eksekusi di meja...',
        currentAction: 'Menulis patch dan validasi endpoint handler di meja kerja',
      });
      state.addEvent({
        type: 'complete',
        message: `[OK] Lead PM & Tim menyelaraskan kontrak dan membuka blokir ${blocked.name}`,
        agentId: blocked.id,
        details: 'Subnet proxy whitelist diterapkan ke gateway.',
      });
      return;
    }

    // --- 2. ADVANCE ACTIVE WORKERS IN PARALLEL (Multi-Agent Concurrent Execution) ---
    if (runningAgents.length > 0) {
      // Advance each running agent in parallel
      for (const luckyAgent of runningAgents) {
        const deltaProgress = Math.floor(Math.random() * 7) + 5;
        const newProgress = Math.min(100, luckyAgent.progress + deltaProgress);
        const newTokens = luckyAgent.metrics.tokensGenerated + Math.floor(Math.random() * 200) + 100;

      // Update associated task if exists
      let taskCompleted = false;
      if (luckyAgent.currentTaskId) {
        const associatedTask = tasks.find((t) => t.id === luckyAgent.currentTaskId);
        if (associatedTask) {
          if (newProgress >= 100) {
            taskCompleted = true;
            // Workflow handoff: if developer (frontend/backend) finished, send to review!
            const nextStatus: TaskStatus =
              luckyAgent.role === 'frontend' || luckyAgent.role === 'backend' ? 'review' : 'done';
            state.moveTask(associatedTask.id, nextStatus);

            state.addEvent({
              type: nextStatus === 'done' ? 'complete' : 'progress',
              message: `${luckyAgent.name} menyelesaikan ${associatedTask.key} (Beralih ke ${nextStatus.toUpperCase()})`,
              agentId: luckyAgent.id,
              taskId: associatedTask.id,
              taskKey: associatedTask.key,
            });

            // Jika reviewer/QA menyelesaikan audit (nextStatus === 'done'), Intern otomatis push & open PR
            if (nextStatus === 'done' && (luckyAgent.role === 'reviewer' || luckyAgent.role === 'qa')) {
              const missionId = associatedTask.key.toLowerCase().replace(/[^a-z0-9-]/g, '-');
              fetch(`/api/backend/intern/missions/${missionId}/create-pr`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  title: associatedTask.title,
                  summary: `Audit diselesaikan oleh ${luckyAgent.name} (${luckyAgent.role.toUpperCase()}).\n\nDeskripsi Task:\n${associatedTask.description}`,
                }),
              })
                .then((r) => r.json())
                .then((prRes) => {
                  if (prRes.success && prRes.pr_url) {
                    set((s) => ({
                      tasks: s.tasks.map((t) =>
                        t.id === associatedTask.id
                          ? { ...t, prUrl: prRes.pr_url, prNumber: prRes.pr_number }
                          : t
                      ),
                    }));
                    state.addEvent({
                      type: 'artifact',
                      message: `[PR] AI Intern membuka Pull Request untuk ${associatedTask.key}: ${prRes.pr_url}`,
                      details: prRes.pr_url,
                    });
                  }
                })
                .catch(() => {});

              // Auto-capture bug experience jika task berkaitan dengan bug/fix/vulnerability
              const isBugTask =
                associatedTask.title.toLowerCase().includes('bug') ||
                associatedTask.title.toLowerCase().includes('fix') ||
                associatedTask.title.toLowerCase().includes('error') ||
                associatedTask.title.toLowerCase().includes('vulnerability') ||
                (associatedTask.tags && associatedTask.tags.some((tg: string) => tg.toLowerCase() === 'bug' || tg.toLowerCase() === 'qa'));

              if (isBugTask) {
                fetch('/api/backend/tasks/auto-bug-experience', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    task_id: associatedTask.id,
                    task_key: associatedTask.key,
                    title: associatedTask.title,
                    description: associatedTask.description,
                    result_or_thought: luckyAgent.currentThought,
                  }),
                })
                  .then((r) => r.json())
                  .then((expRes) => {
                    if (expRes.success && !expRes.skipped) {
                      state.addEvent({
                        type: 'artifact',
                        message: `[KNOWLEDGE BUG] AI Intern mendokumentasikan postmortem ke project & global: ${expRes.data?.filename}`,
                      });
                    }
                  })
                  .catch(() => {});
              }
            }

            // Relieve current agent into casual idle break leaving the desk
            const casualActivities: ('coffee' | 'phone' | 'stretch' | 'nap')[] = [
              'coffee',
              'phone',
              'stretch',
              'nap',
            ];
            const nextActivity =
              casualActivities[Math.floor(Math.random() * casualActivities.length)];
            const nextLocation: AgentLocation =
              nextActivity === 'coffee'
                ? 'coffee_bar'
                : nextActivity === 'stretch'
                ? 'walking'
                : 'lounge';

            get().updateAgent(luckyAgent.id, {
              status: 'idle',
              idleActivity: nextActivity,
              locationState: nextLocation,
              currentTask: null,
              currentTaskId: null,
              progress: 0,
              elapsedTime: 0,
              currentThought:
                nextActivity === 'coffee'
                  ? '[BREAK] Tugas selesai. Berjalan ke coffee bar menikmati espresso hangat...'
                  : nextActivity === 'phone'
                  ? '[LOUNGE] Tugas selesai. Duduk santai di sofa lounge membaca referensi di smartphone...'
                  : nextActivity === 'stretch'
                  ? '[WALK] Tugas selesai. Mondar-mandir jalan santai di lorong meregangkan kaki...'
                  : '[REST] Tugas selesai. Duduk rileks di lounge memulihkan energi kognitif (Zzz)...',
              currentAction:
                nextActivity === 'coffee'
                  ? 'Pergi ke coffee bar (Coffee Break)'
                  : nextActivity === 'phone'
                  ? 'Duduk di sofa lounge cek ponsel'
                  : nextActivity === 'stretch'
                  ? 'Mondar-mandir jalan santai'
                  : 'Istirahat santai di sofa lounge',
              metrics: {
                ...luckyAgent.metrics,
                tasksCompleted: luckyAgent.metrics.tasksCompleted + 1,
                tokensGenerated: newTokens,
              },
            });

            // If task went to review, dispatch Reviewer agent automatically if available!
            if (nextStatus === 'review') {
              const reviewerAgent = agents.find((a) => a.role === 'reviewer');
              if (reviewerAgent && reviewerAgent.status === 'idle') {
                get().updateAgent(reviewerAgent.id, {
                  status: 'reviewing',
                  idleActivity: 'standby',
                  locationState: 'at_desk',
                  currentTask: `Audit PR untuk ${associatedTask.key}`,
                  currentTaskId: associatedTask.id,
                  progress: 20,
                  currentThought: `[REVIEW] Kembali ke meja kerja: Membaca AST diff & security checklist ${associatedTask.key}...`,
                  currentAction: `Melakukan code review ${associatedTask.key} di meja`,
                });
                state.addEvent({
                  type: 'start',
                  message: `Eleanor Wright (Reviewer) kembali ke meja untuk mengaudit ${associatedTask.key}`,
                  agentId: reviewerAgent.id,
                  taskId: associatedTask.id,
                  taskKey: associatedTask.key,
                });
              }
            }
            continue;
          } else {
            // Update task progress in sync
            set((s) => ({
              tasks: s.tasks.map((t) =>
                t.id === luckyAgent.currentTaskId ? { ...t, progress: newProgress } : t
              ),
            }));
          }
        }
      }

      if (!taskCompleted) {
        // Trigger real AI call to 9Router asynchronously to generate thoughts and actions
        if (luckyAgent.currentTaskId && Math.random() > 0.5) {
          const associatedTask = tasks.find((t) => t.id === luckyAgent.currentTaskId);
          if (associatedTask) {
            executeAgentTaskStep({
              agentName: luckyAgent.name,
              agentRole: luckyAgent.role,
              agentModel: luckyAgent.model,
              taskTitle: associatedTask.title,
              taskDescription: associatedTask.description,
              taskKey: associatedTask.key,
              stage: (luckyAgent.role === 'frontend' || luckyAgent.role === 'backend' || luckyAgent.role === 'intern') ? 'implement' : luckyAgent.role === 'reviewer' ? 'review' : 'plan',
            })
              .then((aiRes) => {
                get().updateAgent(luckyAgent.id, {
                  currentThought: `[AI] [9Router]: ${aiRes.thought}`,
                  currentAction: aiRes.action,
                  metrics: {
                    ...luckyAgent.metrics,
                    tokensGenerated: luckyAgent.metrics.tokensGenerated + aiRes.tokensGenerated,
                  },
                });

                if (aiRes.artifactCode) {
                  set((s) => ({
                    tasks: s.tasks.map((t) =>
                      t.id === associatedTask.id
                        ? {
                            ...t,
                            artifacts: [
                              ...(t.artifacts || []),
                              {
                                name: `${associatedTask.key}_output.ts`,
                                type: 'code' as const,
                                path: `/artifacts/${associatedTask.key}_output.ts`,
                              },
                            ],
                          }
                        : t
                    ),
                  }));
                }
              })
              .catch((err) => {
                console.warn('Fallback simulation due to 9Router error:', err);
              });
          }
        }

        // Dynamic realistic cognitive thoughts based on role
        let nextThought = 'Mengoptimalkan AST bytecode dan validasi schema...';
        if (luckyAgent.role === 'product_manager') {
          const pmThoughts = [
            'Meninjau user journey funnel dan acceptance criteria sprint...',
            'Menyelaraskan OKR tim engineering dengan roadmap produk...',
            'Menganalisis feedback pengguna dan memecah tiket epics...',
          ];
          nextThought = pmThoughts[Math.floor(Math.random() * pmThoughts.length)];
        } else if (luckyAgent.role === 'frontend') {
          const feThoughts = [
            'Mengoptimalkan render pipeline komponen React dan state hook...',
            'Menyempurnakan responsive layout dan estetika antarmuka UI...',
            'Membangun Three.js scene canvas shader dan material visual...',
            'Menghubungkan websocket store ke visual reactive board...',
          ];
          nextThought = feThoughts[Math.floor(Math.random() * feThoughts.length)];
        } else if (luckyAgent.role === 'backend') {
          const devThoughts = [
            'Menulis unit tests crypto di /src/auth/jwt.service.ts...',
            'Menyusun skema JWKS asymmetric public key rotation...',
            'Memvalidasi batas clock skew leeway toleransi 5 detik...',
            'Mengoptimalkan bytecode traversal dan garbage collection...',
          ];
          nextThought = devThoughts[Math.floor(Math.random() * devThoughts.length)];
        } else if (luckyAgent.role === 'intern') {
          const internThoughts = [
            'Mempelajari modul codebase dan membuat regression tests...',
            'Membantu memvalidasi edge-case error boundary dan logging...',
            'Menulis dokumentasi panduan onboarding developer junior...',
          ];
          nextThought = internThoughts[Math.floor(Math.random() * internThoughts.length)];
        } else if (luckyAgent.role === 'reviewer') {
          const revThoughts = [
            'Memeriksa CWE-208 timing discrepancy pada token comparison...',
            'Validasi sanitasi header X-Forwarded-For...',
            'Memeriksa kesesuaian typing strict mode TypeScript...',
          ];
          nextThought = revThoughts[Math.floor(Math.random() * revThoughts.length)];
        } else if (luckyAgent.role === 'qa') {
          const testThoughts = [
            'Menjalankan audit kerentanan Strix Autonomous Security Scanner...',
            'Strix memindai CWE/OWASP edge-case & boundary limits via 9Router...',
            'Menjalankan pen-testing dinamis & fuzz testing pada API endpoints...',
            'Evaluasi cakupan test coverage & validasi zero-day vulnerability...',
          ];
          nextThought = testThoughts[Math.floor(Math.random() * testThoughts.length)];

          // Panggil Strix scan di background secara asynchronous (10% chance per tick)
          if (Math.random() > 0.88) {
            fetch('/api/backend/qa/strix-scan', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                model: luckyAgent.model,
                task_id: luckyAgent.currentTaskId,
              }),
            })
              .then((r) => r.json())
              .then((res) => {
                if (res.summary) {
                  state.addEvent({
                    type: 'progress',
                    message: `[SECURITY] [STRIX QA]: ${res.summary}`,
                    agentId: luckyAgent.id,
                  });
                }
              })
              .catch(() => {});
          }
        }

        get().updateAgent(luckyAgent.id, {
          progress: newProgress,
          elapsedTime: luckyAgent.elapsedTime + 4,
          currentThought: nextThought,
          metrics: {
            ...luckyAgent.metrics,
            tokensGenerated: newTokens,
          },
        });

        if (Math.random() > 0.6) {
          state.addEvent({
            type: 'progress',
            message: `${luckyAgent.name}: ${nextThought.slice(0, 48)}... [${newProgress}%]`,
            agentId: luckyAgent.id,
          });
        }
      }
    }
  }

    // --- 3. AUTONOMOUS DISPATCH: Direct task assignment to matching Role Agents in Parallel ---
    if (idleAgents.length > 0 && pendingTasks.length > 0) {
      let availableIdleAgents = [...idleAgents];
      const tasksToAssign = [...pendingTasks];

      for (const targetTask of tasksToAssign) {
        if (availableIdleAgents.length === 0) break;

        let devCandidate: typeof availableIdleAgents[0] | undefined;
        if (targetTask.assignedToAgentId) {
          devCandidate = availableIdleAgents.find((a) => a.id === targetTask.assignedToAgentId);
        }
        if (!devCandidate) {
          // Find matching role based on tags or title
          devCandidate = availableIdleAgents.find((a) =>
            (targetTask.tags && targetTask.tags.some((tag) => tag.toLowerCase() === a.role.toLowerCase())) ||
            targetTask.title.toLowerCase().includes(`[${a.role.toLowerCase()}]`)
          );
        }
        if (!devCandidate) {
          // Fallback to suitable role if no direct match
          devCandidate = availableIdleAgents.find(
            (a) => a.role === 'researcher' || a.role === 'frontend' || a.role === 'backend' || a.role === 'qa' || a.role === 'intern'
          );
        }

        if (devCandidate) {
          const candidateId = devCandidate.id;
          availableIdleAgents = availableIdleAgents.filter((a) => a.id !== candidateId);

          get().updateAgent(candidateId, {
            status:
              devCandidate.role === 'researcher'
                ? 'reviewing'
                : devCandidate.role === 'qa'
                ? 'testing'
                : devCandidate.role === 'reviewer'
                ? 'reviewing'
                : 'coding',
            idleActivity: 'standby',
            locationState: 'at_desk',
            currentTask: targetTask.title,
            currentTaskId: targetTask.id,
            progress: 8,
            elapsedTime: 1,
            currentThought: `Kembali ke meja kerja: Memulai ${targetTask.key} (${targetTask.title})...`,
            currentAction: `Menulis kode untuk ${targetTask.title} di meja kerja`,
          });

          set((s) => ({
            tasks: s.tasks.map((t) =>
              t.id === targetTask.id
                ? {
                    ...t,
                    status: 'running',
                    assignedToAgentId: candidateId,
                    startTime: Date.now(),
                    progress: 8,
                  }
                : t
            ),
          }));

          state.addEvent({
            type: 'start',
            message: `▶ ${targetTask.key} ditugaskan ke ${devCandidate.name} (kembali ke meja kerja)`,
            agentId: candidateId,
            taskId: targetTask.id,
            taskKey: targetTask.key,
          });
          if (state.soundEnabled) playSound('blip');
        }
      }
    }

    // --- 4. REVIEW TASK COMPLETION ---
    if (reviewTasks.length > 0 && Math.random() > 0.6) {
      const revTask = reviewTasks[0];
      state.moveTask(revTask.id, 'done');
      return;
    }

    // --- 5. NATURAL IDLE ACTIVITY & OFFICE EXPLORATION (Agents leave desks, wander & socialize) ---
    if (idleAgents.length >= 2 && Math.random() > 0.5) {
      // SOCIAL INTERACTION: Pair of idle agents meet and chat! (Hanya animasi visual di 3D, tidak dicatat ke log aktivitas)
      const candA = idleAgents[0];
      const candB = idleAgents[1];

      get().updateAgent(candA.id, {
        locationState: 'chatting',
        idleActivity: 'standby',
        currentThought: `[SYNC] Berdiskusi dengan ${candB.name} tentang optimasi performa & arsitektur...`,
        currentAction: `Mengobrol dengan ${candB.name} di collaboration table`,
      });
      get().updateAgent(candB.id, {
        locationState: 'chatting',
        idleActivity: 'standby',
        currentThought: `[SYNC] Berbagi wawasan dengan ${candA.name} di collaboration table...`,
        currentAction: `Mengobrol dengan ${candA.name} di collaboration table`,
      });
      return;
    }

    if (idleAgents.length > 0 && Math.random() > 0.4) {
      const candidate = idleAgents[Math.floor(Math.random() * idleAgents.length)];
      const locationsPool: { act: IdleActivity; loc: AgentLocation; thought: string; action: string }[] = [
        {
          act: 'coffee',
          loc: 'coffee_bar',
          thought: '[BREAK] Berjalan ke coffee bar menikmati espresso hangat...',
          action: 'Berdiri di coffee bar menikmati kopi',
        },
        {
          act: 'phone',
          loc: 'lounge',
          thought: '[LOUNGE] Duduk santai di sofa lounge mengecek dokumentasi di ponsel...',
          action: 'Duduk santai di sofa lounge',
        },
        {
          act: 'stretch',
          loc: 'walking',
          thought: '[WALK] Mondar-mandir jalan santai di lorong meregangkan kaki & pikiran...',
          action: 'Mondar-mandir santai di lorong kantor',
        },
        {
          act: 'standby',
          loc: 'whiteboard',
          thought: '[SPEC] Mempelajari diagram arsitektur sistem pada whiteboard...',
          action: 'Berdiri menganalisis whiteboard',
        },
      ];

      const choice = locationsPool[Math.floor(Math.random() * locationsPool.length)];

      get().updateAgent(candidate.id, {
        idleActivity: choice.act,
        locationState: choice.loc,
        currentThought: choice.thought,
        currentAction: choice.action,
      });
      // Catatan: Aktivitas santai/idle seperti kopi atau istirahat tidak dicatat ke log aktivitas
    }
  },

  resetSimulation: () => {
    set({
      agents: STANDBY_AGENTS,
      tasks: [],
      events: [],
      mission: STANDBY_MISSION,
      missions: [STANDBY_MISSION],
      tasksByMission: { [STANDBY_MISSION.id]: [] },
      selectedAgentId: null,
      selectedTaskId: null,
      focusedAgentId: null,
      cameraPreset: 'isometric',
    });
    get().addEvent({
      type: 'message',
      message: 'Office simulator reset to initial state benchmark.',
    });
  },

  triggerEscalation: () => {
    const { agents, addEvent, updateAgent, soundEnabled } = get();
    const candidate = agents.find((a) => a.status === 'coding' || a.status === 'testing');
    if (!candidate) return;

    updateAgent(candidate.id, {
      status: 'blocked',
      currentThought: '[ALERT] ESCALATION: Upstream schema contract mismatch detected! Awaiting resolution.',
      currentAction: 'Blocked by dependency on /api/v1/jwks endpoint failure',
    });

    addEvent({
      type: 'escalation',
      message: `[ALERT] ESCALATION: ${candidate.name} is BLOCKED on ${candidate.currentTask || 'task execution'}!`,
      agentId: candidate.id,
      details: 'Critical dependency failure reported. Alert sent to Lead PM & Antigravity.',
    });

    if (soundEnabled) playSound('alert');
  },

  resolveEscalation: () => {
    const { agents, addEvent, updateAgent, soundEnabled } = get();
    const blockedAgent = agents.find((a) => a.status === 'blocked');
    if (!blockedAgent) return;

    updateAgent(blockedAgent.id, {
      status: 'coding',
      currentThought: '[OK] Blocker resolved by PM & Antigravity patch. Resuming code execution...',
      currentAction: 'Compiling patched endpoint handler',
    });

    addEvent({
      type: 'complete',
      message: `[OK] Blocker resolved for ${blockedAgent.name} by Antigravity Patch!`,
      agentId: blockedAgent.id,
      details: 'CIDR header subnet whitelisted in reverse proxy configuration.',
    });

    if (soundEnabled) playSound('chime');
  },

  injectBugTest: () => {
    const { addTask, addEvent, soundEnabled } = get();
    addTask({
      title: 'Fix Race Condition in Distributed Token Blacklist',
      description: 'Simulated high-concurrency race condition causing token replay during node failover.',
      priority: 'critical',
      tags: ['Bug', 'Hotfix', 'Redis'],
      estimatedTime: 120,
    });

    addEvent({
      type: 'error',
      message: '[INCIDENT] Race condition in Distributed Token Blacklist reported on production canary!',
      details: 'Automated test suite flagged 2 dirty reads out of 50,000 requests.',
    });

    if (soundEnabled) playSound('alert');
  },

  switchMission: async (missionId: string) => {
    const { mission, tasks, missions, tasksByMission, addEvent } = get();
    if (mission.id === missionId) return;

    const savedMap = { ...tasksByMission, [mission.id]: tasks };
    const savedMissions = missions.map((m) =>
      m.id === mission.id
        ? {
            ...m,
            tasksTotal: tasks.length,
            tasksCompleted: tasks.filter((t) => t.status === 'done').length,
          }
        : m
    );

    const target = savedMissions.find((m) => m.id === missionId);
    if (!target) return;

    let nextTasks = savedMap[missionId];
    if (!nextTasks) {
      nextTasks = [];
      try {
        const res = await fetch(`/api/missions/${encodeURIComponent(missionId)}`);
        if (res.ok) {
          const payload = await res.json();
          const backendTasks = payload?.mission?.tasks;
          if (Array.isArray(backendTasks)) {
            nextTasks = backendTasks.map((bt: Record<string, unknown>, idx: number) => ({
              id: String(bt.id || `bt-${idx}`),
              key: `TSK-${idx + 1}`,
              title: String(bt.title || 'Task'),
              description: String(bt.description || ''),
              status: bt.status === 'completed' ? 'done' : bt.status === 'in_progress' ? 'running' : 'pending',
              priority: (bt.priority as Task['priority']) || 'medium',
              assignedToAgentId: bt.assigned_to ? String(bt.assigned_to) : null,
              model: null,
              progress: bt.status === 'completed' ? 100 : 0,
              startTime: null,
              elapsedTime: 0,
              estimatedTime: 180,
              tags: [],
              artifacts: [],
              subtasks: [],
            }));
          }
        }
      } catch {
        // Offline fallback: keep empty task list
      }
      savedMap[missionId] = nextTasks;
    }

    set({
      mission: target,
      tasks: nextTasks,
      missions: savedMissions,
      tasksByMission: savedMap,
      selectedTaskId: null,
    });
    addEvent({ type: 'message', message: `[MISSION] Beralih ke misi: ${target.title}` });
  },

  createNewMission: (title: string, description = '') => {
    const cleanTitle = title.trim();
    if (!cleanTitle) return;
    const { mission, tasks, missions, tasksByMission, addEvent } = get();
    const id = `mission-${Date.now().toString(36)}`;
    const newMission: Mission = {
      id,
      title: cleanTitle,
      description: description.trim() || cleanTitle,
      status: 'planning',
      progress: 0,
      startTime: Date.now(),
      estimatedTotalSeconds: 600,
      tasksCompleted: 0,
      tasksTotal: 0,
      targetBranch: `intern/${id}`,
    };

    const updatedMap = { ...tasksByMission, [mission.id]: tasks, [id]: [] };
    const updatedMissions = [
      newMission,
      ...missions.map((m) =>
        m.id === mission.id
          ? { ...m, tasksTotal: tasks.length, tasksCompleted: tasks.filter((t) => t.status === 'done').length }
          : m
      ),
    ];

    set({
      mission: newMission,
      tasks: [],
      missions: updatedMissions,
      tasksByMission: updatedMap,
      selectedTaskId: null,
    });
    addEvent({ type: 'start', message: `[MISSION] Misi baru dibuat: ${cleanTitle}` });
  },

  syncMissionsFromBackend: async () => {
    try {
      const res = await fetch('/api/missions?limit=25');
      if (!res.ok) return;
      const data = await res.json();
      const rows = Array.isArray(data?.missions) ? data.missions : [];
      if (rows.length === 0) return;

      const { missions } = get();
      const existingIds = new Set(missions.map((m) => m.id));
      const additions: Mission[] = rows
        .filter((r: Record<string, unknown>) => r.id && !existingIds.has(String(r.id)))
        .map((r: Record<string, unknown>) => ({
          id: String(r.id),
          title: String(r.title || r.goal || 'Mission'),
          description: String(r.goal || ''),
          status: (r.status as Mission['status']) || 'planning',
          progress: 0,
          startTime: Date.now(),
          estimatedTotalSeconds: 600,
          tasksCompleted: 0,
          tasksTotal: 0,
          targetBranch: `intern/${String(r.id)}`,
        }));

      if (additions.length > 0) {
        set((state) => ({ missions: [...additions, ...state.missions.filter((m) => m.id !== STANDBY_MISSION.id)] }));
        if (get().mission.id === STANDBY_MISSION.id && get().tasks.length === 0) {
          await get().switchMission(additions[0].id);
        }
      }
    } catch {
      // Backend offline
    }
  },

  setOperatorName: (name: string) => {
    const clean = name.trim() || 'Operator';
    if (typeof window !== 'undefined') localStorage.setItem('kibi_operator_name', clean);
    set({ operatorName: clean });
  },

  fetchTaskComments: async (taskId: string) => {
    try {
      const res = await fetch(`/api/backend/tasks/${encodeURIComponent(taskId)}/comments`);
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data?.comments)) {
        set((state) => ({
          taskComments: { ...state.taskComments, [taskId]: data.comments },
        }));
      }
    } catch {
      // Backend offline
    }
  },

  addTaskComment: async (taskId: string, message: string) => {
    const text = message.trim();
    if (!text) return;
    const author = get().operatorName || 'Operator';
    try {
      const res = await fetch(`/api/backend/tasks/${encodeURIComponent(taskId)}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ author, message: text }),
      });
      if (!res.ok) return;
      const data = await res.json();
      if (data?.comment) {
        set((state) => {
          const prev = state.taskComments[taskId] || [];
          if (prev.some((c) => c.id === data.comment.id)) return state;
          return { taskComments: { ...state.taskComments, [taskId]: [...prev, data.comment] } };
        });
      }
    } catch {
      // Backend offline
    }
  },

  syncAgentModelsFrom9Router: async (forceAll = false) => {
    const models = await fetchAvailableModels();
    const liveIds = models.map((m) => m.id).filter(Boolean);
    if (liveIds.length === 0) return 0;

    const liveSet = new Set(liveIds);
    let updatedCount = 0;
    set((state) => ({
      agents: state.agents.map((ag) => {
        if (!forceAll && liveSet.has(ag.model)) return ag;
        updatedCount += 1;
        return { ...ag, model: pickLiveModelForRole(ag.role, liveIds) };
      }),
    }));

    if (updatedCount > 0) {
      get().addEvent({
        type: 'progress',
        message: `[9ROUTER] Auto-pasang model live ke ${updatedCount} agen (${liveIds.length} model tersedia)`,
      });
    }
    return updatedCount;
  },

  fetchWorkspace: async () => {
    try {
      const res = await fetch('/api/backend/workspace');
      if (!res.ok) return;
      const data = await res.json();
      if (data?.workspace_path) {
        set({ activeWorkspacePath: data.workspace_path });
      }
    } catch {
      // Backend offline; keep current state
    }
  },

  initEventStream: () => {
    let eventSource: EventSource | null = null;
    let reconnectTimeout: any = null;

    const connect = () => {
      try {
        eventSource = new EventSource('/api/events/stream');

        eventSource.onopen = () => {
          set({ isLiveConnected: true });
          get().fetchWorkspace();
          get().syncMissionsFromBackend();
          get().syncAgentModelsFrom9Router();
        };

        eventSource.addEventListener('connected', (e: MessageEvent) => {
          try {
            const payload = JSON.parse(e.data);
            get().addEvent({
              type: 'start',
              message: `[BRIDGE] ${payload.message || 'Live SSE Terhubung'}`,
            });
          } catch {}
        });

        eventSource.addEventListener('mission_created', (e: MessageEvent) => {
          try {
            const raw = JSON.parse(e.data);
            const data = raw.data || raw;
            const m = data.mission;
            if (!m?.id) return;
            const rawTasks = Array.isArray(data.tasks) ? data.tasks : [];
            const mappedTasks: Task[] = rawTasks.map((t: Record<string, unknown>, idx: number) => {
              const role = String(t.assignedRole || 'backend').toLowerCase();
              const matchedAgent = get().agents.find((a) => a.role === role);
              return {
                id: String(t.id || `t-${m.id}-${idx + 1}`),
                key: `TSK-${idx + 1}`,
                title: String(t.title || 'Task'),
                description: String(t.acceptanceCriteria || `Estimated: ${t.estimatedMinutes || 20}m`),
                status: 'pending',
                priority: 'medium',
                assignedToAgentId: matchedAgent?.id || null,
                model: matchedAgent?.model || null,
                progress: 0,
                startTime: null,
                elapsedTime: 0,
                estimatedTime: Number(t.estimatedMinutes || 20) * 60,
                tags: [role.toUpperCase()],
                artifacts: [],
                subtasks: [],
              };
            });
            const newMission: Mission = {
              id: String(m.id),
              title: String(m.title || m.goal || 'Mission'),
              description: String(m.goal || ''),
              status: 'planning',
              progress: 0,
              startTime: Date.now(),
              estimatedTotalSeconds: mappedTasks.reduce((acc, t) => acc + t.estimatedTime, 0),
              tasksCompleted: 0,
              tasksTotal: mappedTasks.length,
              targetBranch: String(m.branch || `intern/${m.id}`),
            };
            set((state) => ({
              mission: newMission,
              tasks: mappedTasks,
              missions: [newMission, ...state.missions.filter((x) => x.id !== newMission.id && x.id !== STANDBY_MISSION.id)],
              tasksByMission: { ...state.tasksByMission, [newMission.id]: mappedTasks },
            }));
            get().addEvent({
              type: 'start',
              message: `[LIVE SSE] Misi baru dari AGY/PM: ${newMission.title} (${mappedTasks.length} tugas)`,
            });
          } catch {}
        });

        eventSource.addEventListener('task_created', (e: MessageEvent) => {
          try {
            const raw = JSON.parse(e.data);
            const data = raw.data || raw;
            const existing = get().tasks.find((t) => t.id === data.task_id);
            if (!existing) {
              get().addTask({
                title: data.title,
                description: data.description || '',
                priority: data.priority || 'medium',
                tags: [data.role ? data.role.toUpperCase() : 'TASK'],
              });
              get().addEvent({
                type: 'start',
                message: `[LIVE SSE] Tiket baru masuk dari backend: "${data.title}"`,
                details: `Role: ${data.role || 'General'}`,
              });
            }
          } catch {}
        });

        eventSource.addEventListener('pr_created', (e: MessageEvent) => {
          try {
            const raw = JSON.parse(e.data);
            const data = raw.data || raw;
            get().addEvent({
              type: 'artifact',
              message: `[LIVE SSE] Pull Request dibuat otomatis: ${data.title}`,
              details: data.pr_url,
            });
            // Update link PR pada task yang cocok
            set((s) => ({
              tasks: s.tasks.map((t) =>
                t.title.toLowerCase().includes(data.title.toLowerCase()) || (t.key && data.mission_id && data.mission_id.includes(t.key.toLowerCase()))
                  ? { ...t, prUrl: data.pr_url, prNumber: data.pr_number }
                  : t
              ),
            }));
          } catch {}
        });

        eventSource.addEventListener('task_status_updated', (e: MessageEvent) => {
          try {
            const raw = JSON.parse(e.data);
            const data = raw.data || raw;
            get().addEvent({
              type: 'progress',
              message: `[LIVE SSE] Status task #${data.task_id} diupdate ke ${data.status}`,
            });
          } catch {}
        });

        eventSource.addEventListener('task_completed', (e: MessageEvent) => {
          try {
            const raw = JSON.parse(e.data);
            const data = raw.data || raw;
            get().addEvent({
              type: 'complete',
              message: `[LIVE SSE] Task #${data.task_id} selesai. Artefak ringkasan tersimpan.`,
              details: data.summary,
            });
          } catch {}
        });

        eventSource.addEventListener('task_comment_added', (e: MessageEvent) => {
          try {
            const raw = JSON.parse(e.data);
            const comment = raw.data || raw;
            if (comment?.task_id && comment?.id) {
              set((state) => {
                const prev = state.taskComments[comment.task_id] || [];
                if (prev.some((c) => c.id === comment.id)) return state;
                return {
                  taskComments: { ...state.taskComments, [comment.task_id]: [...prev, comment] },
                };
              });
              get().addEvent({
                type: 'message',
                message: `[COLLAB] ${comment.author} mengomentari task #${comment.task_id}`,
                details: comment.message,
              });
            }
          } catch {}
        });

        eventSource.addEventListener('workspace_updated', (e: MessageEvent) => {
          try {
            const raw = JSON.parse(e.data);
            const data = raw.data || raw;
            if (data.workspace_path) {
              set({ activeWorkspacePath: data.workspace_path });
              get().addEvent({
                type: 'progress',
                message: `[LIVE SSE] Workspace aktif: ${data.workspace_path}`,
              });
            }
          } catch {}
        });

        eventSource.addEventListener('workspace_files_changed', (e: MessageEvent) => {
          try {
            const raw = JSON.parse(e.data);
            const data = raw.data || raw;
            const applied = Array.isArray(data.applied) ? data.applied : [];
            if (applied.length > 0) {
              const timestamp = getFormattedTime();
              const newEdits = applied.map((item: { path?: string; action?: string }) => ({
                role: data.role || 'agent',
                path: item.path || '',
                action: item.action || 'edit',
                timestamp,
              }));
              set((state) => ({
                recentWorkspaceEdits: [...newEdits, ...state.recentWorkspaceEdits].slice(0, 15),
              }));
              get().addEvent({
                type: 'complete',
                message: `[LIVE SSE] ${data.role || 'Agent'} mengubah ${applied.length} file di workspace`,
                details: applied.map((item: { action?: string; path?: string }) => `${item.action}: ${item.path}`).join(', '),
              });
            }
          } catch {}
        });

        eventSource.onerror = () => {
          set({ isLiveConnected: false });
          if (eventSource) {
            eventSource.close();
            eventSource = null;
          }
          // Retry reconnection after 5 seconds
          reconnectTimeout = setTimeout(connect, 5000);
        };
      } catch (err) {
        set({ isLiveConnected: false });
        reconnectTimeout = setTimeout(connect, 5000);
      }
    };

    connect();

    return () => {
      if (reconnectTimeout) clearTimeout(reconnectTimeout);
      if (eventSource) {
        eventSource.close();
        set({ isLiveConnected: false });
      }
    };
  },
}));
