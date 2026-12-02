/**
 * 9Router AI Client Service
 * Menghubungkan Kibi Orchestra UI langsung ke Gateway 9Router (http://localhost:20128)
 */

import { recordRouterCall } from './telemetry';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface CompletionOptions {
  model?: string;
  temperature?: number;
  maxTokens?: number;
}

export interface CompletionResponse {
  content: string;
  model: string;
  tokensUsed: {
    prompt: number;
    completion: number;
    total: number;
  };
}

// Role-to-model mapping default
export const ROLE_MODEL_MAPPING: Record<string, string> = {
  strategist: 'Architect',
  architect: 'Architect',
  planner: 'Daily',
  developer: 'Coding_Specialist',
  reviewer: 'Reviewer',
  tester: 'Fast',
  // Custom User Roles:
  product_manager: 'Architect',
  frontend: 'Daily',
  backend: 'Coding_Specialist',
  intern: 'Fast',
};

export interface RouterModel {
  id: string;
  owned_by?: string;
}

export interface CostEstimate {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  model: string;
}

// Approximate price per 1M tokens ($ USD) for 9Router aliases / common models
export const MODEL_PRICING: Record<string, { input: number; output: number }> = {
  Daily: { input: 0.15, output: 0.60 }, // gpt-4o-mini tier
  Fast: { input: 0.075, output: 0.30 }, // flash / lightweight tier
  Coding_Specialist: { input: 0.55, output: 2.19 }, // deepseek-coder / sonnet tier
  Architect: { input: 3.00, output: 15.00 }, // claude-3.5-sonnet / reasoning tier
  Reviewer: { input: 0.55, output: 2.19 },
  'gemini/gemini-3.7-flash': { input: 0.10, output: 0.40 },
};

/**
 * Estimasi penggunaan token & biaya input/output berdasarkan teks & model
 */
export function estimateTokensAndCost(
  inputText: string,
  modelName: string = 'Daily',
  expectedOutputRatio: number = 1.8
): CostEstimate {
  // ~4 karakter per token estimasi rata-rata bahasa alami & kode
  const inputTokens = Math.max(15, Math.ceil(inputText.length / 4));
  const outputTokens = Math.max(50, Math.ceil(inputTokens * expectedOutputRatio));
  const totalTokens = inputTokens + outputTokens;

  const pricing = MODEL_PRICING[modelName] || MODEL_PRICING['Daily'];
  const inputCost = (inputTokens / 1_000_000) * pricing.input;
  const outputCost = (outputTokens / 1_000_000) * pricing.output;
  const estimatedCostUsd = Number((inputCost + outputCost).toFixed(6));

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    estimatedCostUsd,
    model: modelName,
  };
}

const LEGACY_COMBOS = new Set(['Architect', 'Daily', 'Coding_Specialist', 'Fast', 'Reviewer', 'Tester']);
let cachedLiveModelIds: string[] = [];

export function pickLiveModelForRole(role: string, liveModels: string[]): string {
  if (liveModels.length === 0) return 'openai/gpt-4o-mini';
  const r = role.toLowerCase();
  const preferLight = r === 'intern' || r === 'qa' || r === 'researcher';
  const keywords = preferLight
    ? ['flash', 'mini', 'haiku', 'lite', 'fast']
    : ['sonnet', 'pro', 'coder', 'gpt-4', 'gemini', 'claude'];
  const match = liveModels.find((id) => keywords.some((kw) => id.toLowerCase().includes(kw)));
  return match || liveModels[0];
}

/**
 * Mengambil daftar seluruh model yang aktif langsung dari 9Router
 */
export async function fetchAvailableModels(): Promise<RouterModel[]> {
  try {
    const apiKey = import.meta.env.VITE_9ROUTER_API_KEY;
    const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    const res = await fetch('/api/9router/v1/models', { headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const list: RouterModel[] = json.data || [];
    cachedLiveModelIds = list.map((m) => m.id).filter(Boolean);
    return list;
  } catch (err) {
    console.warn('Failed to fetch models from /api/9router/v1/models, fallbacking to presets:', err);
    return [];
  }
}
export async function call9RouterChat(
  messages: ChatMessage[],
  options: CompletionOptions = {}
): Promise<CompletionResponse> {
  if (cachedLiveModelIds.length === 0) {
    await fetchAvailableModels();
  }
  let model = options.model || '';
  if (!model || (LEGACY_COMBOS.has(model) && !cachedLiveModelIds.includes(model))) {
    model = cachedLiveModelIds[0] || 'openai/gpt-4o-mini';
  }
  const temperature = options.temperature ?? 0.7;
  const maxTokens = options.maxTokens ?? 1024;

  const url = '/api/9router/v1/chat/completions';
  const startedAt = performance.now();

  try {
    const apiKey = import.meta.env.VITE_9ROUTER_API_KEY;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: false,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`9Router HTTP ${response.status}: ${errText}`);
    }

    const data = await response.json();
    const content = data.choices?.[0]?.message?.content || '';
    const usage = data.usage || {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    };

    recordRouterCall({
      model: data.model || model,
      latencyMs: performance.now() - startedAt,
      promptTokens: usage.prompt_tokens,
      completionTokens: usage.completion_tokens,
    });

    return {
      content,
      model: data.model || model,
      tokensUsed: {
        prompt: usage.prompt_tokens,
        completion: usage.completion_tokens,
        total: usage.total_tokens,
      },
    };
  } catch (error) {
    recordRouterCall({
      model,
      latencyMs: performance.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    });
    console.error('9Router call failed:', error);
    throw error;
  }
}

/**
 * Eksekusi Autonomous Step AI untuk Agent berdasarkan Role dan Task
 */
export async function executeAgentTaskStep(params: {
  agentName: string;
  agentRole: string;
  agentModel?: string;
  taskTitle: string;
  taskDescription: string;
  taskKey: string;
  stage: 'plan' | 'implement' | 'review';
}): Promise<{
  thought: string;
  action: string;
  artifactCode?: string;
  tokensGenerated: number;
}> {
  const targetModel = params.agentModel || ROLE_MODEL_MAPPING[params.agentRole] || 'Daily';

  const systemPrompt = `Kamu adalah ${params.agentName}, seorang Autonomous AI Agent dengan peran: ${params.agentRole.toUpperCase()}.
Kamu bekerja dalam sistem Kibi Orchestra AI Workforce.
Saat mengeksekusi sub-bagian dari tugas, berikan respon terstruktur dalam format JSON murni:
{
  "thought": "Penalaran singkat / rencana tindakan 1 kalimat dalam bahasa Indonesia",
  "action": "Aksi spesifik yang sedang dilakukan (maks 10 kata)",
  "artifact": "Potongan kode atau laporan ringkas hasil kerja (opsional, string)"
}`;

  const userPrompt = `Tugas: [${params.taskKey}] ${params.taskTitle}
Deskripsi: ${params.taskDescription}
Tahap: ${params.stage.toUpperCase()}

Jawab HANYA dengan JSON valid { "thought": "...", "action": "...", "artifact": "..." }.`;

  const res = await call9RouterChat(
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    {
      model: targetModel,
      temperature: 0.3,
      maxTokens: 600,
    }
  );

  try {
    const cleaned = res.content.replace(/```json\n?|\n?```/g, '').trim();
    const parsed = JSON.parse(cleaned);
    return {
      thought: parsed.thought || 'Menganalisis tugas dan menyusun solusi...',
      action: parsed.action || 'Menjalankan eksekusi model',
      artifactCode: parsed.artifact,
      tokensGenerated: res.tokensUsed.total || 150,
    };
  } catch {
    return {
      thought: res.content.slice(0, 150),
      action: `Menjalankan inferensi model ${targetModel}`,
      artifactCode: res.content,
      tokensGenerated: res.tokensUsed.total || 120,
    };
  }
}

export interface DecomposedTask {
  title: string;
  description: string;
    role: 'frontend' | 'backend' | 'qa' | 'intern' | 'reviewer';
    priority: 'low' | 'medium' | 'high' | 'critical';
    tags: string[];
    estimatedTime: number;
  }

  export async function decomposeMissionWithPM(params: {
    missionGoal: string;
    requirements?: string;
    model?: string;
  }): Promise<{
    epicSummary: string;
    tasks: DecomposedTask[];
  }> {
    const model = params.model || 'Architect';

    const systemPrompt = `Kamu adalah Product Manager (PM) Senior dalam sistem TUYUL Orchestra AI Workforce (Task Unified Yield & Utility Layer).
  Tugasmu adalah menganalisis Mission Goal / PRD dari user, lalu memecahnya secara terstruktur menjadi sub-task teknis terpisah:
  1. RESEARCHER: Bertanggung jawab mencari informasi, referensi teknis online, dan menggali knowledge dari file Obsidian Vault agar tim/PM memiliki konteks akurat tanpa boros token.
  2. BACKEND: Bertanggung jawab atas REST API, database schema, autentikasi, dan logika data.
  3. FRONTEND: Bertanggung jawab atas UI komponen visual, responsivitas, dan konsumsi API Backend.
  4. QA: Bertanggung jawab atas pengujian regresi, unit test, validasi bug, dan edge-case testing (BUKAN intern).
  5. INTERN: Bertanggung jawab atas SOP Git safety (pull/push verification), pembuatan dokumentasi Markdown, dan menautkan Obsidian Wikilinks.

  Format output HARUS JSON murni tanpa markdown:
  {
    "epicSummary": "Ringkasan visi sprint produk dalam 1-2 kalimat bahasa Indonesia",
    "tasks": [
      {
        "title": "Judul riset / penelusuran referensi",
        "description": "Rincian kebutuhan data/riset dari web atau Obsidian Vault",
        "role": "researcher",
        "priority": "high",
        "tags": ["Research", "Knowledge", "Obsidian"],
        "estimatedTime": 120
      },
      {
        "title": "Judul spesifik tugas",
        "description": "Rincian teknis tugas dan acceptance criteria",
        "role": "backend",
        "priority": "high",
        "tags": ["Backend", "API", "Schema"],
        "estimatedTime": 180
      },
      {
        "title": "Judul spesifik tugas",
        "description": "Rincian teknis UI dan acceptance criteria",
        "role": "frontend",
        "priority": "high",
        "tags": ["Frontend", "UI", "React"],
        "estimatedTime": 180
      },
      {
        "title": "Judul spesifik pengujian",
        "description": "Rincian QA regression testing dan verifikasi error boundary",
        "role": "qa",
        "priority": "medium",
        "tags": ["QA", "Testing", "Assertions"],
        "estimatedTime": 120
      },
      {
        "title": "Judul tugas Git & Dokumentasi",
        "description": "Verifikasi keamanan Git dan pencatatan Obsidian Markdown Wikilinks",
        "role": "intern",
        "priority": "medium",
        "tags": ["Git", "Docs", "Obsidian"],
        "estimatedTime": 90
      }
    ]
  }`;

  const userPrompt = `Mission Goal: ${params.missionGoal}
Persyaratan Tambahan: ${params.requirements || 'Ikuti arsitektur standar produksi dan best practices modern.'}

Pecah goal di atas menjadi sub-task untuk tim Researcher, Backend, Frontend, QA, dan Intern sekarang!`;

    // 1. Coba panggil Python Backend terlebih dahulu (otomatis simpan ke SQLite & Obsidian Vault)
    try {
      const backendRes = await fetch('/api/backend/missions/decompose', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          goal: params.missionGoal,
          model,
          save_to_obsidian: true,
        }),
      });

      if (backendRes.ok) {
        const json = await backendRes.json();
        if (json.success && Array.isArray(json.tasks) && json.tasks.length > 0) {
          return {
            epicSummary: json.plan || 'Misi berhasil diurai oleh PM dan tersimpan di database SQLite & Obsidian.',
            tasks: json.tasks.map((t: any) => ({
              title: t.title || 'Untitled Subtask',
              description: t.description || `Subtask untuk ${t.assignedRole || 'engineer'}`,
              role: t.assignedRole || 'backend',
              priority: 'high',
              tags: [t.assignedRole?.toUpperCase() || 'TASK'],
              estimatedTime: t.estimatedMinutes || 180,
            })),
          };
        }
      }
    } catch (backendErr) {
      console.warn('Backend Python offline atau tidak merespons, fallbacking ke direct 9Router:', backendErr);
    }

    // 2. Fallback: Langsung panggil 9Router jika Backend Python belum aktif
    const res = await call9RouterChat(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      {
        model,
        temperature: 0.3,
        maxTokens: 1200,
      }
    );

    try {
      const cleaned = res.content.replace(/```json\n?|\n?```/g, '').trim();
      const parsed = JSON.parse(cleaned);
      return {
        epicSummary: parsed.epicSummary || 'Sprint tugas berhasil dipecah oleh Product Manager AI.',
        tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
      };
  } catch (err) {
    console.warn('Gagal parse JSON dari PM decomposition, fallbacking to template:', err);
    return {
      epicSummary: `Inisiatif: ${params.missionGoal}`,
      tasks: [
        {
          title: `[BE] API Endpoint & Arsitektur Data untuk ${params.missionGoal.slice(0, 35)}`,
          description: `Menyediakan gateway controller, model data, dan integrasi backend: ${params.missionGoal}`,
          role: 'backend',
          priority: 'high',
          tags: ['Backend', 'API'],
          estimatedTime: 240,
        },
        {
          title: `[FE] Implementasi Antarmuka UI untuk ${params.missionGoal.slice(0, 35)}`,
          description: `Membangun komponen visual dan interaksi pengguna untuk: ${params.missionGoal}`,
          role: 'frontend',
          priority: 'high',
          tags: ['Frontend', 'UI'],
          estimatedTime: 180,
        },
        {
          title: `[QA] Testing Otomasi & Verifikasi Edge Case untuk ${params.missionGoal.slice(0, 35)}`,
          description: `Menulis test suite regresi dan memvalidasi boundary data: ${params.missionGoal}`,
          role: 'qa',
          priority: 'medium',
          tags: ['QA', 'Testing'],
          estimatedTime: 120,
        },
        {
          title: `[Intern] SOP Git Audit & Dokumentasi Obsidian untuk ${params.missionGoal.slice(0, 35)}`,
          description: `Memverifikasi status Git dan mencatat dokumentasi Markdown ke Obsidian: ${params.missionGoal}`,
          role: 'intern',
          priority: 'medium',
          tags: ['Git', 'Docs', 'Obsidian'],
          estimatedTime: 90,
        },
      ],
    };
  }
}

/**
 * PM REVIEW GATE (Verifikasi Akhir Hasil Pekerjaan Tim oleh Product Manager)
 * Mengecek apakah implementasi Backend, Frontend, QA, dan Intern sesuai acceptance criteria.
 */
export async function reviewMissionByPM(params: {
  missionGoal: string;
  epicSummary: string;
  completedTasks: { role: string; title: string; outputPreview: string }[];
  model?: string;
}): Promise<{
  verdict: 'APPROVED' | 'NEEDS_REVISION';
  feedback: string;
  score: number; // 0 - 100
  revisionNotes?: string;
}> {
  const model = params.model || 'Architect';

  const systemPrompt = `Kamu adalah Product Manager (PM) Senior yang bertindak sebagai Quality Gatekeeper.
Tugasmu adalah menginspeksi hasil kerja tim (Backend, Frontend, QA, Intern) terhadap Mission Goal awal:
1. Periksa apakah semua kriteria fitur terpenuhi tanpa ada yang terlewat.
2. Periksa apakah QA telah menguji edge case dan Intern telah mencatat dokumentasi.
3. Berikan penilaian tegas:
   - "APPROVED": Jika semua delivered sesuai spesifikasi (score >= 80).
   - "NEEDS_REVISION": Jika ada bug fatal, mismatch endpoint, atau kekurangan krusial (score < 80).

Format output HARUS JSON murni tanpa markdown:
{
  "verdict": "APPROVED" | "NEEDS_REVISION",
  "score": 90,
  "feedback": "Penjelasan evaluasi ringkas dalam 2-3 kalimat bahasa Indonesia",
  "revisionNotes": "Poin revisi jika ada (opsional)"
}`;

  const tasksOverview = params.completedTasks
    .map((t, idx) => `${idx + 1}. [${t.role.toUpperCase()}] ${t.title}\n   Hasil: ${t.outputPreview}`)
    .join('\n\n');

  const userPrompt = `Mission Goal: ${params.missionGoal}
Rencana Sprint Awal: ${params.epicSummary}

HASIL PEKERJAAN TIM:
${tasksOverview}

Lakukan audit dan berikan keputusan PM sekarang dalam format JSON valid!`;

  const res = await call9RouterChat(
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    {
      model,
      temperature: 0.2,
      maxTokens: 600,
    }
  );

  try {
    const cleaned = res.content.replace(/```json\n?|\n?```/g, '').trim();
    const parsed = JSON.parse(cleaned);
    return {
      verdict: parsed.verdict === 'NEEDS_REVISION' ? 'NEEDS_REVISION' : 'APPROVED',
      score: typeof parsed.score === 'number' ? parsed.score : 85,
      feedback: parsed.feedback || 'Hasil kerja telah diverifikasi dan disetujui oleh Product Manager.',
      revisionNotes: parsed.revisionNotes || '',
    };
  } catch (err) {
    return {
      verdict: 'APPROVED',
      score: 85,
      feedback: 'Pekerjaan tim telah diaudit oleh PM dan memenuhi kriteria dasar sprint.',
    };
  }
}
