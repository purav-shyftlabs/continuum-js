// Side-effect entry for the apps' runnable entry points: registers the Redis session provider and
// the mem0 memory provider, which Python's `import continuum` registers implicitly. Import it by
// relative path from an entry point (not from modules the tests load).
import "@shyftlabs/continuum-session-redis";
import "@shyftlabs/continuum-memory-mem0";
