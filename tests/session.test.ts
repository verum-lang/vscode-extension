import { describe, expect, it, vi } from 'vitest';
import { SessionController } from '../src/session';

describe('lifetime of the language client', () => {
    it('coalesces a restart storm during startup, releases the old client before starting the next', async () => {
        const first = Promise.withResolvers<void>();
        const ready = Promise.withResolvers<void>();
        const log: string[] = [];
        let path = 'initial';
        const controller = new SessionController(() => {
            const name = path;
            return {
                async start() {
                    log.push('start ' + name);
                    if (name === 'initial') { ready.resolve(); await first.promise; }
                },
                async dispose() { log.push('stop ' + name); },
            };
        }, error => { throw error; });
        const running = controller.reload();
        await ready.promise;
        for (let i = 0; i < 500; i++) {
            path = String(i);
            expect(controller.reload()).toBe(running);
        }
        first.resolve();
        await running;
        await controller.close();
        await controller.reload();
        expect(log).toEqual(['start initial', 'stop initial', 'start 499', 'stop 499']);
    });

    it('disposes a failed startup, permits retry, and does not recreate a disabled client', async () => {
        let enabled = true;
        const stop = vi.fn(async () => {});
        const start = vi.fn(async () => {}).mockRejectedValueOnce(new Error('start failed'));
        const report = vi.fn();
        const controller = new SessionController(() => enabled ? {start, dispose: stop} : undefined, report);
        await controller.reload();
        expect(stop).toHaveBeenCalledTimes(1);
        expect(report).toHaveBeenCalledTimes(1);
        await controller.reload();
        enabled = false;
        await controller.reload();
        await controller.close();
        expect(start).toHaveBeenCalledTimes(2);
        expect(stop).toHaveBeenCalledTimes(2);
    });
});
