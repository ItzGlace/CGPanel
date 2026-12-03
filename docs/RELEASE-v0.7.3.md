Fix Database Studio catalog loading and recovery in 0.7.3.

- Database operations parse only subprocess stdout as JSON. Bounded stderr and exit status stay separate; nonzero exit, timeout and malformed JSON return safe actionable errors. Existing human-readable exec callers retain their behavior. Stdin writes now share the execution timeout and concurrent pipe draining.
- Exhaust aggregate and locked-row metadata results before reusing PyMySQL SSCursor. Close/exhaust table and SQL results before commit/rollback, including truncated SQL. Streaming, result limits, engine timeouts, ownership checks and optimistic row tokens remain in place.
- Render database selection before catalog discovery. Catalog/table failures replace loading with Retry; database switching and stale response/navigation guards remain usable. SQL responses are tied to their originating database/view.
- No production data, grants or schema migrations are changed.

Investigation: stdout/stderr concatenation is the confirmed transport defect. PyMySQL's "Previous unbuffered result was left incomplete" is a reproducible candidate path from the previous fetchone/reuse behavior; exact deployed stderr and installed driver version have not been captured, so this is not recorded as the observed production trigger.

Regression coverage: Rust transport tests cover JSON plus stderr/exit 0, malformed JSON, nonzero exit and blocked stdin timeout. Standalone browser tests cover catalog/table failures, Retry, all four views, switching and stale responses/navigation. Disposable host integration tests cover MariaDB/PostgreSQL catalog, CRUD, Structure, SQL truncation, concurrent edit protection and privilege isolation; successful calls must have clean stderr. These run through Rust checks CI. See the commit's CI result for executed Linux/engine evidence; local Windows syntax/browser results alone do not establish engine compatibility.
