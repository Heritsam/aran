import { z } from "zod";

export const WorkspaceIdSchema = z.string().trim().min(1).brand<"WorkspaceId">();
export type WorkspaceId = z.infer<typeof WorkspaceIdSchema>;

const SimulationQuotaSchema = z.object({
  used: z.number().nullable().optional(),
  limit: z.number().nullable().optional(),
  remaining: z.number().nullable().optional(),
  unit: z.string().optional(),
  day: z.string().optional(),
});

const MeResponseSchema = z.object({
  authenticated: z.boolean().optional(),
  simulation_quota: SimulationQuotaSchema.optional(),
});

export type QuotaInfo = z.infer<typeof MeResponseSchema>;

const WorkspaceEntrySchema = z
  .object({
    workspace_id: WorkspaceIdSchema,
  })
  .passthrough();

export type WorkspaceEntry = z.infer<typeof WorkspaceEntrySchema>;

const ListWorkspacesResponseSchema = z.object({
  workspaces: z.array(WorkspaceEntrySchema).default([]),
});

const CreateWorkspaceResponseSchema = z.object({
  workspace_id: WorkspaceIdSchema,
});

export class WorkspaceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceUnavailableError";
  }
}

const CONTROL_TIMEOUT_MS = 30_000;
const STATS_TIMEOUT_MS = 10_000;
const CLEANUP_TIMEOUT_MS = 30_000;

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

function redactText(text: string, secret: string): string {
  return secret.length > 0 ? text.split(secret).join("[redacted]") : text;
}

export class GiuliaWorkspaceClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(options: { readonly baseUrl: string; readonly apiKey: string }) {
    this.baseUrl = stripTrailingSlashes(options.baseUrl);
    this.apiKey = options.apiKey;
  }

  private headers(workspaceId?: WorkspaceId): Record<string, string> {
    return workspaceId
      ? { "X-API-Key": this.apiKey, "X-Workspace-ID": workspaceId }
      : { "X-API-Key": this.apiKey };
  }

  async fetchQuota(): Promise<QuotaInfo | null> {
    try {
      const response = await fetch(`${this.baseUrl}/me`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(STATS_TIMEOUT_MS),
      });
      if (!response.ok) {
        return null;
      }
      const raw: unknown = await response.json();
      const parsed = MeResponseSchema.safeParse(raw);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  async listWorkspaces(): Promise<readonly WorkspaceEntry[]> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/api/workspaces`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
      });
    } catch {
      throw new WorkspaceUnavailableError(
        "Could not check your Giulia workspaces. Check your API key and connection, then retry.",
      );
    }
    if (!response.ok) {
      const detail = redactText(await response.text(), this.apiKey).slice(0, 1024);
      throw new WorkspaceUnavailableError(
        `Giulia list workspaces failed (HTTP ${response.status}): ${detail}`,
      );
    }
    const raw: unknown = await response.json();
    return ListWorkspacesResponseSchema.parse(raw).workspaces;
  }

  async prepare(options: { readonly force: boolean }): Promise<number> {
    const existing = await this.listWorkspaces();
    if (existing.length === 0) {
      return 0;
    }
    if (!options.force) {
      const ids = existing.map((entry) => entry.workspace_id).join(", ");
      throw new WorkspaceUnavailableError(
        `Open Giulia workspace(s) found (${ids}). Close them first or rerun with --force to delete them.`,
      );
    }
    const outcomes = await Promise.all(
      existing.map(async (entry) => ({
        workspaceId: entry.workspace_id,
        ok: await this.deleteWorkspace(entry.workspace_id),
      })),
    );
    const failed = outcomes.find((item) => !item.ok);
    if (failed) {
      throw new WorkspaceUnavailableError(
        `Could not delete existing workspace ${failed.workspaceId}. Wait for any running simulation and retry.`,
      );
    }
    return outcomes.length;
  }

  async createWorkspace(options: {
    readonly maxRuns: number;
    readonly profileId: string | null;
  }): Promise<WorkspaceId> {
    const payload: Record<string, unknown> = { max_runs: options.maxRuns };
    if (options.profileId !== null) {
      payload["profile_id"] = options.profileId;
    }
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/api/create_workspace`, {
        method: "POST",
        headers: { ...this.headers(), "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
      });
    } catch {
      throw new WorkspaceUnavailableError(
        "Could not confirm workspace creation. Check your connection and open workspaces, then retry with --resume.",
      );
    }
    if (!response.ok) {
      const detail = redactText(await response.text(), this.apiKey).slice(0, 1024);
      if (response.status === 429 && detail.includes("Workspace quota exceeded")) {
        throw new WorkspaceUnavailableError(
          "Giulia workspace limit reached. Close your existing workspace, then rerun with --resume or --force.",
        );
      }
      throw new WorkspaceUnavailableError(
        `Giulia create_workspace failed (HTTP ${response.status}): ${detail}`,
      );
    }
    const raw: unknown = await response.json();
    const parsed = CreateWorkspaceResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new WorkspaceUnavailableError(
        "Giulia returned an invalid workspace response; stopping the run.",
      );
    }
    return parsed.data.workspace_id;
  }

  async workspaceStats(workspaceId: WorkspaceId): Promise<Readonly<Record<string, unknown>>> {
    try {
      const response = await fetch(`${this.baseUrl}/api/workspaces/${workspaceId}`, {
        headers: this.headers(workspaceId),
        signal: AbortSignal.timeout(STATS_TIMEOUT_MS),
      });
      if (!response.ok) {
        return {};
      }
      const raw: unknown = await response.json();
      const parsed = z.record(z.string(), z.unknown()).safeParse(raw);
      return parsed.success ? parsed.data : {};
    } catch {
      return {};
    }
  }

  async deleteWorkspace(workspaceId: WorkspaceId): Promise<boolean> {
    try {
      const response = await fetch(`${this.baseUrl}/api/workspaces/${workspaceId}`, {
        method: "DELETE",
        headers: this.headers(workspaceId),
        signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
      });
      return response.ok;
    } catch {
      return false;
    }
  }
}
