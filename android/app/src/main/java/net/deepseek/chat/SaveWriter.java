package net.deepseek.chat;

import java.io.IOException;
import java.io.OutputStream;
import java.util.UUID;
import java.util.concurrent.Executor;

/** One process-wide save lease. Provider operations, including close, run in order off the UI thread. */
final class SaveWriter {
    interface Opener { OutputStream open() throws IOException; }
    interface Chunk { byte[] decode() throws Exception; }
    interface Completion { void complete(Exception failure); }
    private interface Operation { void perform() throws Exception; }
    private enum Stage { PICKING, OPEN, CLOSED }

    private final Executor worker;
    private Lease active;

    SaveWriter(Executor worker) { this.worker = worker; }

    synchronized Lease reserve() {
        if (active != null) return null;
        return active = new Lease();
    }

    final class Lease {
        final String token = UUID.randomUUID().toString();
        private volatile boolean cancelled;
        // Except for the worker-owned stream, all state transitions are under the SaveWriter monitor.
        private Stage stage = Stage.PICKING;
        private boolean working;
        private Completion completion;
        private SaveSession session;

        boolean isCancelled() { return cancelled; }

        boolean open(Opener opener, Completion callback) {
            return submit(Stage.PICKING, Stage.OPEN, () -> session = new SaveSession(opener.open()), callback);
        }

        boolean append(Chunk chunk, Completion callback) {
            return submit(Stage.OPEN, Stage.OPEN, () -> {
                byte[] bytes = chunk.decode();
                if (!cancelled) session.append(bytes);
            }, callback);
        }

        boolean finish(Completion callback) {
            return submit(Stage.OPEN, Stage.CLOSED, () -> session.finish(), callback);
        }

        void cancel() {
            synchronized (SaveWriter.this) {
                if (active != this || cancelled) return;
                cancelled = true;
                completion = null; // Drop the old page/Activity callback even if a remote provider hangs.
                if (working) return; // The in-flight task will close after the provider returns.
                if (stage == Stage.PICKING) {
                    release();
                    return;
                }
                working = true;
            }
            worker.execute(() -> {
                closeStream();
                synchronized (SaveWriter.this) { release(); }
            });
        }

        private boolean submit(Stage expected, Stage next, Operation operation, Completion callback) {
            synchronized (SaveWriter.this) {
                if (active != this || cancelled || working || stage != expected) return false;
                working = true;
                completion = callback;
            }
            worker.execute(() -> run(next, operation));
            return true;
        }

        private void run(Stage next, Operation operation) {
            Exception failure = null;
            try { if (!cancelled) operation.perform(); }
            catch (Exception error) { failure = error; }

            Completion callback = null;
            boolean close;
            synchronized (SaveWriter.this) {
                close = cancelled || failure != null || next == Stage.CLOSED;
                if (!close) {
                    stage = next;
                    working = false;
                    callback = takeCompletion();
                }
            }
            if (close) {
                closeStream();
                synchronized (SaveWriter.this) {
                    release();
                    callback = takeCompletion();
                }
            }
            if (callback != null) callback.complete(failure);
        }

        private void closeStream() {
            if (session != null) {
                session.cancel();
                session = null;
            }
        }

        // Call under the SaveWriter monitor, after the provider is no longer in use.
        private void release() {
            stage = Stage.CLOSED;
            working = false;
            active = null;
        }

        private Completion takeCompletion() {
            Completion current = completion;
            completion = null;
            return current;
        }
    }
}
