package net.deepseek.chat;

import java.io.IOException;
import java.io.OutputStream;

/** Worker-owned streaming output. No complete export is held in RAM. */
final class SaveSession {
    private OutputStream stream;

    SaveSession(OutputStream stream) throws IOException {
        if (stream == null) throw new IOException("Document provider did not open an output stream");
        this.stream = stream;
    }

    void append(byte[] bytes) throws IOException {
        if (stream == null) throw new IOException("Save is closed");
        stream.write(bytes);
    }

    void finish() throws IOException {
        if (stream == null) throw new IOException("Save is closed");
        OutputStream output = stream;
        stream = null;
        try (OutputStream current = output) { current.flush(); }
    }

    void cancel() {
        OutputStream output = stream;
        stream = null;
        if (output != null) {
            try { output.close(); } catch (IOException | RuntimeException ignored) { }
        }
        // An ACTION_CREATE_DOCUMENT result, grant or filename does not prove we own a new file.
        // Never delete it on rollback. The user may need to remove empty or partial output manually.
    }
}
