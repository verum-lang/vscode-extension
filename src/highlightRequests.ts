import { CancellationToken, CancellationTokenSource, Disposable } from 'vscode';

interface Request<T> {
    version: number;
    source: CancellationTokenSource;
    result: Promise<T>;
    readers: number;
}

// Several providers can ask for the same document before the first reply.
// Each caller owns only its subscription, not the shared LSP cancellation.
export class HighlightRequests<Key extends object, T> {
    private readonly active = new Map<Key, Request<T>>();

    cancel(key: Key): void {
        const pending = this.active.get(key);
        if (!pending) { return; }
        this.active.delete(key);
        pending.source.cancel();
    }

    clear(): void {
        for (const key of this.active.keys()) { this.cancel(key); }
    }

    run(key: Key, version: number, reader: CancellationToken,
        load: (token: CancellationToken) => Promise<T>): Promise<T | null> {
        if (reader.isCancellationRequested) { return Promise.resolve(null); }
        let request = this.active.get(key);
        if (request?.version !== version) {
            this.cancel(key);
            const source = new CancellationTokenSource();
            const result = Promise.resolve().then(() => load(source.token)).finally(() => {
                if (this.active.get(key)?.source === source) { this.active.delete(key); }
                source.dispose();
            });
            request = { version, source, result, readers: 0 };
            this.active.set(key, request);
        }
        return this.subscribe(key, request, reader);
    }

    private subscribe(key: Key, request: Request<T>, reader: CancellationToken): Promise<T | null> {
        request.readers++;
        const subscriptions: Disposable[] = [];
        return new Promise<T | null>((resolve, reject) => {
            subscriptions.push(reader.onCancellationRequested(() => {
                if (--request.readers === 0 && this.active.get(key) === request) { this.cancel(key); }
                resolve(null);
            }));
            subscriptions.push(request.source.token.onCancellationRequested(() => resolve(null)));
            request.result.then(resolve, reject);
        }).finally(() => {
            // A cancelled reader must not retain its document until the
            // server eventually answers (or fails to answer) the request.
            for (const subscription of subscriptions) { subscription.dispose(); }
        });
    }
}
