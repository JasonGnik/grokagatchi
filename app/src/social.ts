import { listen } from "@tauri-apps/api/event";
import { FriendsApi, KeychainError, SessionExpired, configured } from "./friends-api";
import { Handle, PokeKind, publication, type Period, type ScreenMode, type Snapshot } from "./friends";
import type { FeedSnapshot } from "./model";
import type { Control } from "./machine";
import type { LocalSettings } from "./shell";

const empty = (): Snapshot => ({ sharing: false, people: [], requests: [], poke: null });

export class Social {
  private api = new FriendsApi();
  private busy = false;
  private syncing = false;
  private generation = 0;
  private nextPush = 0;
  private pending = false;
  private restoring = true;
  readFailed = false;
  period: Period = "today";
  stopping = false;
  private inbox: NonNullable<Snapshot["poke"]>[] = [];
  mode: ScreenMode = { page: "list", index: 0 };
  data = empty();
  me = "";
  message = configured ? "" : "Missing Friends configuration";
  get received() { return this.inbox[0]; }
  get friends() { return this.data.people.filter(p => p.handle !== this.me); }
  get rows() { return [...this.friends.map(p => p.handle), ...this.data.requests, ""]; }
  get target() { const m = this.mode; return "handle" in m ? this.friends.find(p => p.handle === m.handle) : undefined; }

  constructor(private render: () => void, private local: () => { feed?: FeedSnapshot; settings: LocalSettings }) {}

  async start() {
    if (!configured) return;
    await listen<string>("friends-code", ({ payload }) => {
      if (!this.pending || this.local().feed?.demo) return;
      this.pending = false;
      void this.action(async () => {
        await this.resume(await this.api.finish(payload));
      });
    });
    void this.restore();
    window.setInterval(() => void this.sync(), 30000);
  }

  async restore() {
    if (!this.restoring || this.pending) return;
    await this.action(async () => {
      const handle = await this.api.restore();
      if (handle) await this.resume(handle);
      this.restoring = false;
    });
  }

  private async resume(handle: string) {
    this.me = handle;
    this.readFailed = false;
    // Honor pending opt-outs before fetching a snapshot or resuming uploads.
    if (localStorage.getItem(this.stopKey)) await this.stop();
    else await this.refresh();
  }

  private failure(error: unknown) {
    if (error instanceof KeychainError) {
      this.restoring = false;
      this.readFailed = true;
      return "Sign in again";
    }
    if (error instanceof SessionExpired) {
      this.generation++;
      this.restoring = this.stopping = false;
      this.me = "";
      this.data = empty();
      this.inbox = [];
      this.list();
      return "Session expired · sign in";
    }
    return "";
  }

  private async action(run: () => Promise<void>) {
    if (this.local().feed?.demo || this.busy || !configured) return;
    this.busy = true;
    this.message = "Connecting…";
    this.render();
    try {
      await run();
      if (this.message === "Connecting…") this.message = this.api.saveFailed ? "Sign-in not saved" : "";
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      this.message = this.failure(error) || (reason === "cooldown" ? "Wait 1m or until read"
        : reason === "unavailable" ? "Handle unavailable" : "Sync failed · retry");
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private async refresh() {
    const generation = this.generation;
    const data = await this.api.snapshot();
    if (generation !== this.generation) return;
    this.data = data;
    if (!data.sharing) { this.inbox = []; this.list(); }
    if (data.poke) this.inbox.push(data.poke);
    if ("handle" in this.mode && this.mode.page !== "add") {
      const handle = this.mode.handle;
      if (!this.friends.some(p => p.handle === handle)) this.list();
    }
    if (this.mode.page === "list") this.mode.index %= this.rows.length;
    if (this.mode.page === "ranks" && this.mode.offset >= data.people.length) this.mode.offset = 0;
    if (this.mode.page === "visit" && this.mode.offset >= (this.target?.pets.length ?? 0)) this.mode.offset = 0;
  }

  private async sync() {
    if (this.local().feed?.demo || this.busy || this.syncing) return;
    if (this.stopping) return this.action(() => this.stop());
    if (this.restoring) return this.restore();
    if (!this.data.sharing) return;
    this.syncing = true;
    const generation = this.generation;
    try {
      await this.refresh();
      if (!this.data.sharing || this.busy || generation !== this.generation) return;
      if (this.message === "Sync delayed") this.message = "";
      const { feed, settings } = this.local();
      if (!feed?.demo && feed?.status === "live" && feed.summary && Date.now() >= this.nextPush) {
        const counts = await this.api.metrics(this.me);
        if (generation !== this.generation) return;
        await this.api.publish(publication(feed, settings, counts, Date.now()));
        this.nextPush = Date.now() + 50000;
      }
      if (this.api.saveFailed) this.message = "Sign-in not saved";
    } catch (error) {
      if (generation === this.generation && !this.busy) this.message = this.failure(error) || "Sync delayed";
    } finally {
      this.syncing = false;
      this.render();
    }
  }

  private get stopKey() { return "friends-stop:" + this.me; }

  private async stop(signOut = false) {
    // Immediately cancel publication and hide the cache. Only the server can
    // confirm deletion. Never turn a retry into a toggle back to ON.
    this.stopping = true;
    this.data = empty();
    this.inbox = [];
    this.list();
    const logout = signOut || localStorage.getItem(this.stopKey) === "logout";
    localStorage.setItem(this.stopKey, logout ? "logout" : "pending");
    this.render();
    await this.api.share(false);
    if (logout) await this.api.logout();
    localStorage.removeItem(this.stopKey);
    this.stopping = false;
    if (logout) this.me = "";
  }

  toggle(signOut = false) {
    void this.action(async () => {
      if (!this.me) {
        this.restoring = false;
        this.pending = true;
        await this.api.signInWithOAuth();
        this.message = "Finish in browser";
        return;
      }
      this.generation++;
      if (signOut || this.data.sharing || this.stopping) {
        await this.stop(signOut);
      } else {
        await this.api.share(true);
        this.data.sharing = true;
        this.nextPush = 0;
        window.setTimeout(() => void this.sync(), 0);
      }
    });
  }

  private connect(handle: string) {
    if (!Handle.safeParse(handle).success) {
      this.message = "Check GitHub handle";
      return;
    }
    const origin = this.mode;
    const accept = this.data.requests.includes(handle);
    void this.action(async () => {
      await this.api.connect(handle);
      if (this.mode === origin) this.list();
      await this.refresh();
      this.message = accept ? "Friend added" : "Request sent";
    });
  }

  list(index = 0) { this.mode = { page: "list", index }; }
  dismiss() { return this.inbox.shift(); }

  control(control: Control): boolean {
    const mode = this.mode;
    if (control === "back") {
      if (mode.page === "list") return false;
      this.mode = mode.parent;
      if (this.mode.page === "list" && this.mode.index >= this.rows.length) this.list();
      if (this.mode.page === "ranks" && this.mode.offset >= this.data.people.length) this.mode.offset = 0;
      this.message = "";
      return true;
    }
    if (control === "open") {
      if (this.busy) return true;
      if (!this.data.sharing) this.toggle();
      else if (mode.page === "list") {
        const handle = this.rows[mode.index];
        if (!handle) this.mode = { page: "add", handle: "", parent: mode };
        else if (this.data.requests.includes(handle)) this.connect(handle);
        else this.mode = { page: "visit", handle, offset: 0, parent: mode };
      } else if (mode.page === "add") this.connect(mode.handle);
      else if (mode.page === "visit") this.mode = { page: "picker", handle: mode.handle, kind: "wave", parent: mode };
      else if (mode.page === "picker") {
        void this.action(async () => {
          await this.api.poke(mode.handle, mode.kind);
          if (this.mode === mode) this.mode = { ...mode, page: "sent" };
        });
      } else if (mode.page === "sent") this.mode = mode.parent;
      return true;
    }
    if (!["left", "right", "up", "down"].includes(control)) return false;
    const dir = control === "left" || control === "up" ? -1 : 1;
    if (mode.page === "list") mode.index = (mode.index + dir + this.rows.length) % this.rows.length;
    if (mode.page === "picker" && !this.busy) {
      const kinds = PokeKind.options;
      mode.kind = kinds[(kinds.indexOf(mode.kind) + dir + kinds.length) % kinds.length];
    }
    if (mode.page === "ranks") this.period = this.period === "week" ? "today" : "week";
    return true;
  }

  click(action: string) {
    const mode = this.mode;
    if (action === "logout" && this.me) this.toggle(true);
    else if (action === "ranks" && mode.page === "list") this.mode = { page: "ranks", offset: 0, parent: mode };
    else if (action === "list" || action === "ranks") {
      if (mode.page === "ranks" && action === "list") this.mode = mode.parent;
    } else if (action === "more" && (mode.page === "visit" || mode.page === "ranks" || mode.page === "list")) {
      if (mode.page === "list") {
        const next = (Math.floor(mode.index / 4) + 1) * 4;
        mode.index = next >= this.rows.length ? 0 : next;
      } else {
        const size = mode.page === "visit" ? 3 : 5;
        const count = mode.page === "visit" ? this.target?.pets.length ?? 0 : this.data.people.length;
        mode.offset = mode.offset + size >= count ? 0 : mode.offset + size;
      }
    } else if (action.startsWith("visit-") && mode.page === "ranks") {
      this.mode = { page: "visit", handle: action.slice(6), offset: 0, parent: mode };
    } else if (action.startsWith("row-") && mode.page === "list") {
      mode.index = Number(action.slice(4));
      this.control("open");
    } else if (mode.page === "picker" && PokeKind.safeParse(action).success) {
      if (!this.busy) mode.kind = PokeKind.parse(action);
    } else if (action === "period") {
      this.period = this.period === "today" ? "week" : "today";
      if (mode.page === "ranks") mode.offset = 0;
    } else this.control("open");
    this.render();
  }
}
