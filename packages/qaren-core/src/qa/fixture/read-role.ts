import { AsyncLocalStorage } from 'node:async_hooks';

export const TEST_APP = 'com.rndevagent.testapp';
export type Tag = { role: 'after-press' | 'after-blur'; line: number };

type Item = { operation: number; line: number; support: boolean };

export class ReadRole {
  private readonly capturing = new AsyncLocalStorage<Item>();
  private target?: Tag;
  private readonly items = new AsyncLocalStorage<Item | undefined>();
  private ready?: Item;

  // Nested login and interruption work must not replace the parent in its pending callbacks.
  block<T>(run: () => T): T {
    return this.items.run(undefined, run);
  }

  select(tag: Tag): void {
    this.target = tag;
  }

  enter(operation: number, line: number, support: boolean): void {
    this.items.enterWith({ operation, line, support });
  }

  item(): Item | undefined {
    return this.items.getStore();
  }

  completed(role: Tag['role']): void {
    const item = this.item();
    if (item && !item.support && item.line === this.target?.line && this.target.role === role)
      this.ready = item;
  }

  capture<T>(role: Tag['role'], run: () => Promise<T>): Promise<T> {
    const item = this.item();
    if (!item || this.ready !== item || this.target?.role !== role) return run();
    // A failed first capture cannot lend its selection to a retry or a late sender.
    this.ready = undefined;
    const expire = () => {
      this.target = undefined;
    };
    try {
      const capture = this.capturing.run(item, run);
      // Observe settlement without adding a promise turn between the read and its caller.
      void capture.then(expire, expire);
      return capture;
    } catch (error) {
      expire();
      throw error;
    }
  }

  tag(body: { command?: unknown; appBundleId?: unknown; qaReadOnly?: unknown }) {
    if (
      !this.target ||
      !this.item() ||
      this.capturing.getStore() !== this.item() ||
      body.command !== 'snapshot' ||
      body.qaReadOnly !== true
    )
      return;
    const selected = this.target;
    this.target = undefined;
    if (body.appBundleId !== TEST_APP) return;
    return { qaReadRole: selected.role, qaReadLine: selected.line };
  }
}
