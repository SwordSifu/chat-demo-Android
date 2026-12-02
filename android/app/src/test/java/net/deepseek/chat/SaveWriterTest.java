package net.deepseek.chat;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executor;
import org.junit.Test;
import static org.junit.Assert.*;

public class SaveWriterTest {
    private static final class ManualWorker implements Executor {
        final ArrayDeque<Runnable> tasks = new ArrayDeque<>();
        @Override public void execute(Runnable task) { tasks.addLast(task); }
        void runNext() { tasks.removeFirst().run(); }
    }

    private static final class ProviderStream extends OutputStream {
        final ByteArrayOutputStream output = new ByteArrayOutputStream();
        int flushes;
        int closes;
        boolean failWrite;
        boolean failFlush;
        boolean failClose;

        @Override public void write(int value) throws IOException {
            if (failWrite) throw new IOException("write failed");
            output.write(value);
        }
        @Override public void flush() throws IOException {
            flushes++;
            if (failFlush) throw new IOException("flush failed");
        }
        @Override public void close() throws IOException {
            closes++;
            if (failClose) throw new IOException("close failed");
        }
    }

    @Test public void cancelBeforeQueuedOpenNeverTouchesTheProvider() {
        ManualWorker worker = new ManualWorker();
        SaveWriter writer = new SaveWriter(worker);
        SaveWriter.Lease old = writer.reserve();
        assertTrue(old.open(() -> { throw new AssertionError("stale open"); }, error -> fail("stale reply")));
        old.cancel();
        assertNull(writer.reserve());
        worker.runNext();
        assertNotNull(writer.reserve());
    }

    @Test public void cancelWhileProviderIsOpeningDoesNotPublishItsStreamOrQueueNewWork() {
        ManualWorker worker = new ManualWorker();
        SaveWriter writer = new SaveWriter(worker);
        SaveWriter.Lease old = writer.reserve();
        ProviderStream provider = new ProviderStream();
        assertTrue(old.open(() -> {
            old.cancel(); // Reset or Activity teardown while the open call is still in progress.
            assertNull(writer.reserve());
            assertTrue(worker.tasks.isEmpty());
            return provider;
        }, error -> fail("stale token")));
        worker.runNext();
        assertEquals(1, provider.closes);
        assertEquals(0, provider.flushes);
        SaveWriter.Lease current = writer.reserve();
        assertNotNull(current);
        assertNotEquals(old.token, current.token);
        old.cancel();
        assertNull(writer.reserve()); // Calling cancel with the old lease does not release the new owner.
    }

    @Test public void cancelDuringDecodeSkipsWriteAndClosesOnce() {
        ManualWorker worker = new ManualWorker();
        SaveWriter writer = new SaveWriter(worker);
        SaveWriter.Lease save = writer.reserve();
        ProviderStream provider = new ProviderStream();
        assertTrue(save.open(() -> provider, error -> assertNull(error)));
        worker.runNext();
        assertTrue(save.append(() -> { save.cancel(); return new byte[]{42}; }, error -> fail("stale reply")));
        worker.runNext();
        save.cancel();
        assertEquals(0, provider.output.size());
        assertEquals(1, provider.closes);
        assertTrue(worker.tasks.isEmpty());
    }

    @Test public void orderedChunksAndFinishSettleOnlyOnce() {
        ManualWorker worker = new ManualWorker();
        SaveWriter writer = new SaveWriter(worker);
        SaveWriter.Lease save = writer.reserve();
        ProviderStream provider = new ProviderStream();
        List<Exception> replies = new ArrayList<>();
        assertTrue(save.open(() -> provider, replies::add));
        assertFalse(save.open(() -> provider, replies::add));
        assertFalse(save.append(() -> new byte[]{99}, replies::add));
        worker.runNext();
        assertTrue(save.append(() -> new byte[]{1, 2}, replies::add));
        assertFalse(save.finish(replies::add));
        worker.runNext();
        assertTrue(save.append(() -> new byte[]{3}, replies::add));
        worker.runNext();
        assertTrue(save.finish(replies::add));
        worker.runNext();
        assertFalse(save.finish(replies::add));
        save.cancel();
        assertEquals(4, replies.size());
        for (Exception reply : replies) assertNull(reply);
        assertArrayEquals(new byte[]{1, 2, 3}, provider.output.toByteArray());
        assertEquals(1, provider.flushes);
        assertEquals(1, provider.closes);
        assertNotNull(writer.reserve());
    }

    @Test public void nullStreamAndWriteFailuresReleaseTheLease() {
        ManualWorker worker = new ManualWorker();
        SaveWriter writer = new SaveWriter(worker);
        List<Exception> replies = new ArrayList<>();
        SaveWriter.Lease noStream = writer.reserve();
        assertTrue(noStream.open(() -> null, replies::add));
        worker.runNext();
        assertTrue(replies.get(0) instanceof IOException);
        SaveWriter.Lease save = writer.reserve();
        ProviderStream provider = new ProviderStream();
        provider.failWrite = true;
        provider.failClose = true;
        assertTrue(save.open(() -> provider, replies::add));
        worker.runNext();
        assertTrue(save.append(() -> new byte[]{1}, replies::add));
        worker.runNext();
        assertEquals("write failed", replies.get(2).getMessage());
        assertEquals(1, provider.closes);
        assertNotNull(writer.reserve());
    }

    @Test public void flushFailureIsNotSuccessAndDoesNotRetryClose() {
        ManualWorker worker = new ManualWorker();
        SaveWriter writer = new SaveWriter(worker);
        SaveWriter.Lease save = writer.reserve();
        ProviderStream provider = new ProviderStream();
        provider.failFlush = true;
        provider.failClose = true;
        List<Exception> replies = new ArrayList<>();
        assertTrue(save.open(() -> provider, replies::add));
        worker.runNext();
        assertTrue(save.finish(replies::add));
        worker.runNext();
        assertEquals("flush failed", replies.get(1).getMessage());
        assertEquals(1, provider.closes);
        assertNotNull(writer.reserve());
    }

    @Test public void cancellingAnIdleStreamKeepsNewSavesOutUntilCloseReturns() {
        ManualWorker worker = new ManualWorker();
        SaveWriter writer = new SaveWriter(worker);
        SaveWriter.Lease save = writer.reserve();
        ProviderStream provider = new ProviderStream();
        assertTrue(save.open(() -> provider, error -> assertNull(error)));
        worker.runNext();
        save.cancel();
        save.cancel();
        assertEquals(1, worker.tasks.size());
        assertNull(writer.reserve());
        worker.runNext();
        assertEquals(1, provider.closes);
        assertNotNull(writer.reserve());
    }
}
