import { listen } from "@tauri-apps/api/event";
import { FriendsApi, configured } from "./friends-api";
import { Handle, PokeKind, publication, type ScreenMode, type Snapshot } from "./friends";
import type { FeedSnapshot } from "./model";
import type { LocalSettings } from "./shell";

const empty = (): Snapshot => ({ sharing: false, people: [], requests: [], poke: null });
export type Button = "a" | "b" | "c" | "hold-a" | "hold-b" | "hold-c";

export class Social {
  private api = new FriendsApi();
  private busy = false;
  private syncing = false;
  private generation = 0;
  private nextPush = 0;
  private pending = false;
  private selected = "";
  stopping = false;
  private inbox: NonNullable<Snapshot["poke"]>[] = [];
  mode: ScreenMode = { page: "list", index: 0 };
  data = empty();
  me = "";
  message = configured ? "" : "Missing Friends configuration";
  get received() { return this.inbox[0]; }
  get friends() { return this.data.people.filter(p => p.handle !== this.me); }
  get rows() { return [...this.friends.map(p => p.handle), ...this.data.requests, ""]; }
  get target() { return this.friends.find(p => p.handle === this.selected) ?? this.friends[0]; }

  constructor(private render: () => void, private local: () => { feed?: FeedSnapshot; settings: LocalSettings }) {}

  async start() {
    if (!configured) return;
    await listen<string>("friends-code", ({ payload }) => {
      if (!this.pending) return;
      this.pending = false;
      void this.action(async () => {
        this.me = await this.api.finish(payload);
        // A failed opt-out must survive a restart, even with a fresh PKCE session.
        if (localStorage.getItem(this.stopKey)) await this.stop();
        else await this.refresh();
      });
    });
    window.setInterval(() => void this.sync(), 30000);
  }

  private async action(run: () => Promise<void>) {
    if (this.busy || !configured) return;
    this.busy = true;
    this.message = "Connecting…";
    this.render();
    try {
      await run();
      if (this.message === "Connecting…") this.message = "";
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      this.message = reason === "cooldown" ? "Wait 1m or until read"
        : reason === "unavailable" ? "Handle unavailable" : "Sync failed · retry";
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
    if (this.busy || this.syncing) return;
    if (this.stopping) return this.action(() => this.stop());
    if (!this.data.sharing) return;
    this.syncing = true;
    const generation = this.generation;
    try {
      await this.refresh();
      if (!this.data.sharing || this.busy || generation !== this.generation) return;
      if (this.message === "Sync delayed") this.message = "";
      const { feed, settings } = this.local();
      if (feed?.status === "live" && feed.summary && Date.now() >= this.nextPush) {
        const counts = await this.api.merges(this.me);
        if (generation !== this.generation) return;
        await this.api.publish(publication(feed, settings, counts, Date.now()));
        this.nextPush = Date.now() + 50000;
      }
    } catch {
      if (generation === this.generation && !this.busy) this.message = "Sync delayed";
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
    localStorage.removeItem(this.stopKey);
    this.stopping = false;
    if (logout) {
      this.me = "";
      await this.api.logout();
    }
  }

  toggle(signOut = false) {
    void this.action(async () => {
      if (!this.me) {
        this.pending = true;
        await this.api.signIn();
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
    const accept = this.data.requests.includes(handle);
    void this.action(async () => {
      await this.api.connect(handle);
      this.list();
      await this.refresh();
      this.message = accept ? "Friend added" : "Request sent";
    });
  }

  list(index = 0) { this.mode = { page: "list", index }; }
  visit(handle: string) {
    this.selected = handle;
    this.mode = { page: "visit", handle, offset: 0 };
  }

  type(key: string) {
    if (this.mode.page !== "add" || this.received) return false;
    if (/^[a-z0-9-]$/i.test(key)) this.mode.handle = (this.mode.handle + key.toLowerCase()).slice(0, 39);
    else if (key === "Backspace") this.mode.handle = this.mode.handle.slice(0, -1);
    else return false;
    this.message = "";
    return true;
  }

  // Returns false for normal page navigation.
  press(button: Button) {
    if (this.received) { this.inbox.shift(); return true; }
    if (this.busy && button !== "c") return true;
    const mode = this.mode;
    if (!this.busy && configured) this.message = "";
    if (!this.data.sharing) {
      if (!this.me && (button === "a" || button === "c")) this.pending = false;
      if (button === "b") this.toggle();
      return button !== "c" && !(button === "a" && !this.me);
    }
    if (mode.page === "sent") { this.visit(mode.handle); return true; }
    if (mode.page === "add") {
      if (button === "hold-c" || button === "hold-b") this.list();
      if (button === "c") this.type("Backspace");
      if (button === "b") this.connect(mode.handle);
      if (button === "hold-a") this.type("a");
      if (button === "a") {
        const chars = "abcdefghijklmnopqrstuvwxyz0123456789-";
        const at = mode.handle ? chars.indexOf(mode.handle.slice(-1)) : -1;
        mode.handle = mode.handle.slice(0, -1) + chars[(at + 1) % chars.length];
      }
      return true;
    }
    if (mode.page === "picker") {
      if (button === "hold-b") this.visit(mode.handle);
      if (button === "a") mode.kind = PokeKind.options[(PokeKind.options.indexOf(mode.kind) + 1) % 6];
      if (button === "b") {
        const { handle, kind } = mode;
        void this.action(async () => {
          await this.api.poke(handle, kind);
          if (this.mode === mode) this.mode = { page: "sent", handle, kind };
        });
      }
      return true;
    }
    if (button === "c") { this.list(); return false; }
    if (button === "hold-b") { this.list(); return true; }
    if (mode.page === "visit") {
      if (button === "a" && this.friends.length) {
        const next = (this.friends.findIndex(p => p.handle === mode.handle) + 1) % this.friends.length;
        this.visit(this.friends[next].handle);
      }
      if (button === "b") this.mode = { page: "picker", handle: mode.handle, kind: "wave" };
    } else if (mode.page === "ranks") {
      if (button === "hold-a") this.list();
      if (button === "a") { mode.period = mode.period === "week" ? "today" : "week"; mode.offset = 0; }
      if (button === "b" && this.target) this.visit(this.target.handle);
    } else {
      const handle = this.rows[mode.index];
      if (button === "a") mode.index = (mode.index + 1) % this.rows.length;
      if (button === "hold-a") {
        this.selected = handle;
        this.mode = { page: "ranks", period: "today", offset: 0 };
      }
      if (button === "b") {
        if (!handle) this.mode = { page: "add", handle: "" };
        else if (this.data.requests.includes(handle)) this.connect(handle);
        else this.visit(handle);
      }
    }
    return true;
  }

  click(action: string) {
    if (this.busy) return;
    const mode = this.mode;
    if (action === "ranks") this.mode = { page: "ranks", period: "today", offset: 0 };
    else if (action === "list") this.list();
    else if (action === "more" && (mode.page === "visit" || mode.page === "ranks")) {
      const size = mode.page === "visit" ? 3 : 5;
      const count = mode.page === "visit" ? this.target?.pets.length ?? 0 : this.data.people.length;
      mode.offset = mode.offset + size >= count ? 0 : mode.offset + size;
    } else if (action.startsWith("visit-")) this.visit(action.slice(6));
    else if (action.startsWith("row-") && mode.page === "list") {
      mode.index = Number(action.slice(4));
      this.press("b");
    } else if (mode.page === "picker" && PokeKind.safeParse(action).success) mode.kind = PokeKind.parse(action);
    else if (action === "today" || action === "week") this.mode = { page: "ranks", period: action, offset: 0 };
    else this.press("b");
    this.render();
  }
}
