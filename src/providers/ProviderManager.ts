import type { ProviderAdapter } from './base.js';

/** 维护所有已注册的 AI Provider 适配器 */
export class ProviderManager {
  private map = new Map<string, ProviderAdapter>();

  register(adapter: ProviderAdapter): void {
    this.map.set(adapter.name, adapter);
  }

  get(name: string): ProviderAdapter {
    const adapter = this.map.get(name);
    if (!adapter) {
      throw new Error(
        `Unknown provider: "${name}". Registered: ${this.list().join(', ') || '(none)'}`,
      );
    }
    return adapter;
  }

  list(): string[] {
    return [...this.map.keys()];
  }
}
