export interface Session {
    start(): Promise<void>;
    dispose(): Promise<void>;
}

// Serialize server transitions. While starting or stopping, keep just the most
// recent configuration. A stopped client must never be re-used after a path change.
export class SessionController<T extends Session> {
    private current?: T;
    private pending = false;
    private closed = false;
    private running?: Promise<void>;

    constructor(private readonly create: () => T | undefined,
                private readonly onError: (error: unknown) => void) {}

    reload(): Promise<void> {
        if (!this.closed) { this.pending = true; }
        return this.schedule();
    }

    close(): Promise<void> {
        this.closed = true;
        this.pending = true;
        return this.schedule();
    }

    private schedule(): Promise<void> {
        this.running ??= Promise.resolve().then(async () => {
            try {
                while (this.pending) {
                    this.pending = false;
                    await this.stop();
                    if (this.closed || this.pending) { continue; }
                    try {
                        this.current = this.create();
                        await this.current?.start();
                    } catch (error) {
                        await this.stop();
                        if (!this.closed && !this.pending) { this.onError(error); }
                    }
                }
            } finally {
                this.running = undefined;
            }
        });
        return this.running;
    }

    private async stop(): Promise<void> {
        const session = this.current;
        this.current = undefined;
        try { await session?.dispose(); }
        catch (error) { this.onError(error); }
    }
}
