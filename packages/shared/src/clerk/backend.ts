export interface ClerkUserJson {
  id: string;
  username: string | null;
  first_name: string | null;
  last_name: string | null;
  image_url: string | null;
  /** False when image_url is Clerk's generated default picture. */
  has_image?: boolean;
  external_id: string | null;
  private_metadata?: Record<string, unknown>;
  /** Copied from a Clerk invitation. `ddGrant` (creator_grants.id) marks a creator fast-track sign-up. */
  public_metadata?: Record<string, unknown>;
  /** Written by the browser at sign-up (`heardFrom`, `heardFromDetail`). Untrusted survey data: validate before use. */
  unsafe_metadata?: Record<string, unknown>;
  primary_email_address_id: string | null;
  email_addresses: { id: string; email_address: string; verification: { status: string } | null }[];
  external_accounts: { provider: string; provider_user_id: string; verification: { status: string } | null }[];
}

export interface ClerkWaitlistEntryJson { id: string; email_address: string; status: string; /** Epoch ms. */ created_at?: number; /** Epoch ms. */ updated_at?: number; invitation?: ClerkInvitationJson | null }

export interface ClerkInvitationJson { id: string; email_address: string; status: string; /** Epoch ms. */ expires_at?: number | null; url?: string | null; revoked?: boolean }

export class ClerkBackendError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    readonly retryAfterMs: number | null,
  ) {
    super(message);
    this.name = "ClerkBackendError";
  }
  get retryable(): boolean { return this.status === 0 || this.status === 429 || this.status >= 500; }
}

export interface ClerkBackend {
  getUser(clerkUserId: string): Promise<ClerkUserJson>;
  listUsers(query: { externalId?: string; emailAddress?: string; username?: string }): Promise<ClerkUserJson[]>;
  createUser(input: { emailAddress: string; username: string; externalId: string; skipPasswordRequirement: true; skipLegalChecks?: boolean }): Promise<ClerkUserJson>;
  updateUserExternalId(clerkUserId: string, externalId: string): Promise<ClerkUserJson>;
  updateUserMetadata(clerkUserId: string, input: { privateMetadata: Record<string, unknown> }): Promise<ClerkUserJson>;
  createWaitlistEntry(input: { emailAddress: string; notify: boolean }): Promise<ClerkWaitlistEntryJson>;
  listWaitlistEntries(query: { query?: string; status?: string; orderBy?: string; offset?: number; limit?: number }): Promise<{ data: ClerkWaitlistEntryJson[]; totalCount: number }>;
  /** POST /waitlist_entries/{id}/invite. A 409 "already invited" resolves like a success. */
  inviteWaitlistEntry(id: string): Promise<void>;
  /** POST /waitlist_entries/{id}/reject. A 409 "already rejected" resolves like a success. */
  rejectWaitlistEntry(id: string): Promise<void>;
  /** DELETE /users/{id}. A 404 means the user is already gone and resolves like a success. */
  deleteUser(clerkUserId: string): Promise<void>;
  deleteWaitlistEntriesByEmail(email: string): Promise<void>;
  /**
   * POST /invitations. Clerk sends the email itself when `notify` is true; the response `url` holds a ticket that
   * verifies the email, so it is never returned. Errors: 400 `duplicate_record` (a pending invitation exists; retry
   * with `ignoreExisting`), 422 `form_identifier_exists` (the email already has an account), 429 rate limit.
   */
  createInvitation(input: {
    emailAddress: string; redirectUrl: string; publicMetadata?: Record<string, unknown>;
    expiresInDays: number; notify: true; ignoreExisting?: boolean;
  }): Promise<ClerkInvitationJson>;
  /** POST /invitations/{id}/revoke. Already revoked, already accepted or missing resolves like a success. */
  revokeInvitation(id: string): Promise<void>;
  /** Ids of this email's revoked invitations (GET /invitations?status=revoked). Optional so older fakes stay valid. */
  revokedInvitationIds?(email: string): Promise<Set<string>>;
  /** Pending invitations as id -> email, at most `maxPages` pages of 100 (a longer list is cut: the caller treats a missing id as "not pending"). */
  pendingInvitations?(maxPages: number): Promise<Map<string, string>>;
}

/** Complete, read-only audience discovery. Ticket URLs never leave server-side email preparation. */
export interface ClerkDiscoveryBackend extends ClerkBackend {
  listAllUsers(): Promise<ClerkUserJson[]>;
  listAllInvitations(): Promise<ClerkInvitationJson[]>;
  listAllWaitlistEntries(status: "pending" | "invited"): Promise<ClerkWaitlistEntryJson[]>;
}

export function createClerkBackend(opts: { secretKey: string; apiUrl?: string; fetch?: typeof fetch; timeoutMs?: number }): ClerkDiscoveryBackend {
  const apiUrl = (opts.apiUrl ?? "https://api.clerk.com/v1").replace(/\/+$/, "");
  const fetcher = opts.fetch ?? globalThis.fetch;
  const redact = (value: string) => opts.secretKey ? value.split(opts.secretKey).join("[redacted]") : value;

  async function request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 5000);
    try {
      const response = await fetcher(`${apiUrl}${path}`, {
        method, signal: controller.signal,
        headers: { Authorization: `Bearer ${opts.secretKey}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as { errors?: { code?: unknown; message?: unknown }[] } | null;
        if (controller.signal.aborted) throw new ClerkBackendError("Clerk request timed out", 0, null, null);
        const first = payload?.errors?.[0];
        const retryAfter = response.status === 429 ? response.headers.get("Retry-After") : null;
        const seconds = retryAfter !== null && /^\d+(?:\.\d+)?$/.test(retryAfter.trim()) ? Number(retryAfter) : NaN;
        throw new ClerkBackendError(
          redact(typeof first?.message === "string" ? first.message : `Clerk request failed (${response.status})`),
          response.status,
          typeof first?.code === "string" ? redact(first.code) : null,
          Number.isFinite(seconds) ? seconds * 1000 : null,
        );
      }
      // A deleted-object body is informational; an empty 2xx body must not turn a delete into a failure.
      if (method === "DELETE") return await response.json().catch(() => ({})) as T;
      return await response.json() as T;
    } catch (error) {
      if (error instanceof ClerkBackendError) throw error;
      // Transport exceptions may echo headers; never retain their message/cause.
      throw new ClerkBackendError(controller.signal.aborted ? "Clerk request timed out" : "Clerk request failed", 0, null, null);
    } finally {
      clearTimeout(timer);
    }
  }

  function queryPath(path: string, params: URLSearchParams): string {
    const query = params.toString();
    return query ? `${path}?${query}` : path;
  }

  async function listAll<T extends { id: string }>(path: string, filters: Record<string, string> = {}): Promise<T[]> {
    const result: T[] = [], seen = new Set<string>();
    let offset = 0;
    for (let pageNumber = 0; pageNumber < 10000; pageNumber++) {
      const params = new URLSearchParams({ ...filters, limit: "100", offset: String(offset) });
      const raw = await request<unknown>(queryPath(path, params));
      const envelope = raw as { data?: unknown; total_count?: unknown; totalCount?: unknown } | null;
      const page = Array.isArray(raw) ? raw : envelope?.data;
      const total = Array.isArray(raw) ? undefined : envelope?.total_count ?? envelope?.totalCount;
      if (!Array.isArray(page) || (total !== undefined && (!Number.isSafeInteger(total) || Number(total) < 0)))
        throw new ClerkBackendError("Incomplete audience response", 0, null, null);
      let added = 0;
      for (const entry of page) {
        if (!entry || typeof entry.id !== "string" || !entry.id) throw new ClerkBackendError("Invalid audience response", 0, null, null);
        if (seen.has(entry.id) && offset > 0) throw new ClerkBackendError("Incomplete audience response", 0, null, null);
        if (!seen.has(entry.id)) { seen.add(entry.id); result.push(entry as T); added++; }
      }
      offset += page.length;
      if (total !== undefined && offset >= Number(total)) {
        if (result.length !== total) throw new ClerkBackendError("Incomplete audience response", 0, null, null);
        return result;
      }
      if (total === undefined && page.length < 100) return result;
      if (added === 0) throw new ClerkBackendError("Incomplete audience response", 0, null, null);
    }
    throw new ClerkBackendError("Audience pagination limit reached", 0, null, null);
  }

  async function deleteResource(path: string): Promise<void> {
    try { await request(path, "DELETE"); }
    catch (error) { if (!(error instanceof ClerkBackendError) || error.status !== 404) throw error; }
  }

  async function waitlistAction(id: string, action: "invite" | "reject", doneCode: string): Promise<void> {
    try { await request(`/waitlist_entries/${encodeURIComponent(id)}/${action}`, "POST", action === "invite" ? {} : undefined); }
    catch (error) { if (!(error instanceof ClerkBackendError) || error.status !== 409 || error.code !== doneCode) throw error; }
  }

  return {
    listAllUsers() { return listAll<ClerkUserJson>("/users", { order_by: "+created_at" }); },
    listAllInvitations() { return listAll<ClerkInvitationJson>("/invitations", { status: "pending" }); },
    listAllWaitlistEntries(status) { return listAll<ClerkWaitlistEntryJson>("/waitlist_entries", { status, order_by: "+created_at" }); },
    getUser(clerkUserId) { return request(`/users/${encodeURIComponent(clerkUserId)}`); },
    async listUsers(query) {
      // Clerk's own SDK repeats the plain snake_case key for array filters.
      const params = new URLSearchParams();
      if (query.externalId !== undefined) params.append("external_id", query.externalId);
      if (query.emailAddress !== undefined) params.append("email_address", query.emailAddress);
      if (query.username !== undefined) params.append("username", query.username);
      const users = await request<ClerkUserJson[]>(queryPath("/users", params));
      // Never trust an ignored filter: keep only exact matches for every filter given.
      const email = query.emailAddress?.trim().toLowerCase();
      return users.filter(user =>
        (query.externalId === undefined || user.external_id === query.externalId)
        && (email === undefined || user.email_addresses.some(address => address.email_address.trim().toLowerCase() === email))
        && (query.username === undefined || user.username?.toLowerCase() === query.username.toLowerCase()));
    },
    createUser(input) {
      return request("/users", "POST", {
        email_address: [input.emailAddress], username: input.username, external_id: input.externalId,
        skip_password_requirement: input.skipPasswordRequirement,
        ...(input.skipLegalChecks === undefined ? {} : { skip_legal_checks: input.skipLegalChecks }),
      });
    },
    deleteUser(clerkUserId) {
      return deleteResource(`/users/${encodeURIComponent(clerkUserId)}`);
    },
    async deleteWaitlistEntriesByEmail(email) {
      const normalized = email.trim().toLowerCase();
      const ids: string[] = [];
      let offset = 0;
      for (;;) {
        // Clerk's DELETE /v1/waitlist_entries/{id} only accepts pending entries; completed, invited and rejected entries return 409.
        const params = new URLSearchParams({ query: normalized, status: "pending", offset: String(offset), limit: "100" });
        const page = await request<{ data: ClerkWaitlistEntryJson[]; total_count: number }>(queryPath("/waitlist_entries", params));
        for (const entry of page.data) {
          if (entry.status === "pending" && entry.email_address.trim().toLowerCase() === normalized) ids.push(entry.id);
        }
        offset += page.data.length;
        if (offset >= page.total_count) break;
        if (page.data.length === 0) throw new ClerkBackendError("Incomplete waitlist response", 0, null, null);
      }
      // Finish pagination before deleting so offsets still refer to the same entries.
      for (const id of ids) {
        try { await deleteResource(`/waitlist_entries/${encodeURIComponent(id)}`); }
        catch (error) {
          if (!(error instanceof ClerkBackendError) || error.status !== 409) throw error;
        }
      }
    },
    updateUserExternalId(clerkUserId, externalId) { return request(`/users/${encodeURIComponent(clerkUserId)}`, "PATCH", { external_id: externalId }); },
    updateUserMetadata(clerkUserId, input) { return request(`/users/${encodeURIComponent(clerkUserId)}/metadata`, "PATCH", { private_metadata: input.privateMetadata }); },
    inviteWaitlistEntry(id) { return waitlistAction(id, "invite", "waitlist_entry_already_invited"); },
    rejectWaitlistEntry(id) { return waitlistAction(id, "reject", "waitlist_entry_already_rejected"); },
    async createInvitation(input) {
      const json = await request<ClerkInvitationJson & { url?: unknown }>("/invitations", "POST", {
        email_address: input.emailAddress, redirect_url: input.redirectUrl, notify: input.notify,
        expires_in_days: input.expiresInDays, ignore_existing: input.ignoreExisting ?? false,
        ...(input.publicMetadata ? { public_metadata: input.publicMetadata } : {}),
      });
      // Drop the ticket URL here so no caller can pass it on by mistake.
      return { id: json.id, email_address: json.email_address, status: json.status, expires_at: json.expires_at ?? null };
    },
    async revokeInvitation(id) {
      try { await request(`/invitations/${encodeURIComponent(id)}/revoke`, "POST"); }
      catch (error) {
        if (!(error instanceof ClerkBackendError)) throw error;
        if (error.status === 404 || (error.status === 400 && ["invitation_already_revoked", "invitation_already_accepted"].includes(error.code ?? ""))) return;
        throw error;
      }
    },
    async revokedInvitationIds(email) {
      const normalized = email.trim().toLowerCase();
      const revoked = await listAll<ClerkInvitationJson>("/invitations", { status: "revoked", query: normalized });
      return new Set(revoked.filter(item => item.email_address.trim().toLowerCase() === normalized).map(item => item.id));
    },
    async pendingInvitations(maxPages) {
      const pending = new Map<string, string>();
      for (let page = 0, offset = 0; page < maxPages; page++) {
        const result = await request<unknown>(queryPath("/invitations", new URLSearchParams({ status: "pending", limit: "100", offset: String(offset) })));
        const items = Array.isArray(result) ? result : (result as { data?: unknown } | null)?.data;
        if (!Array.isArray(items)) throw new ClerkBackendError("Incomplete invitation response", 0, null, null);
        for (const item of items as ClerkInvitationJson[]) if (typeof item?.id === "string" && typeof item.email_address === "string") pending.set(item.id, item.email_address.trim().toLowerCase());
        if (items.length < 100) break;
        offset += items.length;
      }
      return pending;
    },
    createWaitlistEntry(input) { return request("/waitlist_entries", "POST", { email_address: input.emailAddress, notify: input.notify }); },
    async listWaitlistEntries(query) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) if (value !== undefined) params.append(key === "orderBy" ? "order_by" : key, String(value));
      const result = await request<{ data: ClerkWaitlistEntryJson[]; total_count: number }>(queryPath("/waitlist_entries", params));
      return { data: result.data, totalCount: result.total_count };
    },
  };
}
