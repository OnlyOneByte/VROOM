export const counter = { value: 0 };

const signals = globalThis as unknown as { slowModuleStarted?: () => void };
signals.slowModuleStarted?.();
await new Promise(resolve => setTimeout(resolve, 50));
