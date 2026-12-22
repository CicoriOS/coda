# @oh-my-pi/pi-wire

Shared TypeScript wire contracts for session transcripts, tool rendering, and browser panel UI.

The package contains only JSON-safe protocol shapes and constants. It has no runtime dependencies and is consumed by the CLI (`@oh-my-pi/pi-coding-agent`) and browser clients (`@oh-my-pi/browser-relay`).

## Exports

```ts
import type { SessionEntry } from "@oh-my-pi/pi-wire";
import { INTENT_FIELD, toolIntentLabel } from "@oh-my-pi/pi-wire";
```

Key groups:

- message and transcript entry shapes rendered by transcripts,
- live agent event and task-subagent bus payload shapes,
- panel UI request/response shapes,
- tool intent and shell/trace presentation types,
- stream and skillshare wire contracts.
