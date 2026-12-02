package net.deepseek.chat;

import org.junit.Test;
import static org.junit.Assert.*;

public class SavePickerRequestsTest {
    @Test public void aLateResultCannotConsumeTheNextPagesRequest() {
        SavePickerRequests<String> requests = new SavePickerRequests<>();
        int old = requests.start("old page");
        requests.abandon();
        int current = requests.start("new page");
        assertNotEquals(old, current);
        assertNull(requests.take(old));
        assertEquals("new page", requests.take(current));
        assertNull(requests.take(current));
    }

    @Test public void recreationRestoresOnlyTheCursorNotTheOldRequest() {
        SavePickerRequests<String> original = new SavePickerRequests<>();
        int old = original.start("destroyed Activity");
        SavePickerRequests<String> restored = new SavePickerRequests<>(original.cursor());
        assertNull(restored.take(old));
        int current = restored.start("new Activity");
        assertNotEquals(old, current);
        assertNull(restored.take(old));
        assertEquals("new Activity", restored.take(current));
    }

    @Test public void duplicateAndUnknownResultsDoNotRetireTheLiveRequest() {
        SavePickerRequests<String> requests = new SavePickerRequests<>();
        int finished = requests.start("finished");
        assertEquals("finished", requests.take(finished));
        int next = requests.start("live");
        assertThrows(IllegalStateException.class, () -> requests.start("replacement"));
        assertNull(requests.take(finished));
        assertNull(requests.take(-1));
        assertNull(requests.take(2002)); // Pre-upgrade fixed code is never assigned again.
        assertNull(requests.take(2048));
        assertNull(requests.take(4096));
        assertEquals("live", requests.take(next));
    }

    @Test public void failedLaunchBurnsItsCodeAndExhaustionNeverWraps() {
        SavePickerRequests<String> requests = new SavePickerRequests<>();
        for (int expected = 1; expected <= 2001; expected++) {
            assertEquals(expected, requests.start("failed launch"));
            requests.abandon();
        }
        assertThrows(IllegalStateException.class, () -> requests.start("no code"));
        SavePickerRequests<String> restored = new SavePickerRequests<>(requests.cursor());
        assertThrows(IllegalStateException.class, () -> restored.start("no code"));
        assertThrows(IllegalStateException.class, () -> new SavePickerRequests<>(-1).start("invalid cursor"));
    }
}
