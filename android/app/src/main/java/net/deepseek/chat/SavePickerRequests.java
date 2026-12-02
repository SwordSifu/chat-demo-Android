package net.deepseek.chat;

/** Main-thread correlation. Only the allocation cursor survives Activity recreation. */
final class SavePickerRequests<T> {
    // Leave legacy save code 2002, attachment codes 2048–4095, and permission codes 4096+ unused.
    private static final int FIRST = 1;
    private static final int LAST = 2001;
    private int next;
    private T pending;

    SavePickerRequests(int cursor) {
        next = cursor >= FIRST && cursor <= LAST + 1 ? cursor : LAST + 1;
    }

    SavePickerRequests() { this(FIRST); }

    int start(T request) {
        if (pending != null || next > LAST) throw new IllegalStateException("Save picker is unavailable");
        pending = request;
        return next++;
    }

    T take(int code) {
        if (code != next - 1) return null;
        T request = pending;
        pending = null;
        return request;
    }

    void abandon() { pending = null; }

    // Never rewind abandoned, failed or already delivered codes; a delayed duplicate cannot alias a new request.
    int cursor() { return next; }
}
