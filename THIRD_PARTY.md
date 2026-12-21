# Third-party components and notices

This file records third-party components used by Cicori Coda. It is a working inventory, not legal advice. Verify each component and version before a release.

| Component | License | Use / notes |
|---|---|---|
| Oh-My-Pi (`can1357/oh-my-pi`) | MIT | Upstream source and history, pinned at `v19.2.1` / `b55cd1bb664d8ab46ddc77f2a34eb47555dbf1ac`. Original license: `LICENSE`. |
| `@noble/curves`, `@noble/hashes`, `@noble/ciphers` | MIT | Cryptography primitives (Ed25519, X25519, BLAKE2s, ChaCha20-Poly1305). |
| `werift` | MIT | WebRTC implementation used by relay/P2P transport. |
| `yaml` | ISC | YAML configuration parsing. |
| TSP / Tern SDK (`stencil-hq/tern-sdk`) | MIT | TSP framing; retain notice if code is copied. |
| ompweb (`kahme247/ompweb`) | MIT, (c) agegr | Interaction reference only; no code included. |
| new-api tunnelkit | AGPL-3.0 | Noise_NK parameters and tunnel configuration format compatibility; no AGPL code is linked into the client. |
| Chromium | BSD-3-Clause plus third-party notices | Bundled by Canvas/desktop where applicable; downloaded unmodified. |
| LLVM / clang / clangd | Apache-2.0 with LLVM exception | Developer toolchain; not part of Coda npm package. |
| cmake | BSD-3-Clause | Developer toolchain; not part of Coda npm package. |
| ninja | Apache-2.0 | Developer toolchain; not part of Coda npm package. |
| Git for Windows | GPLv2 and MSYS2 components | Bundled by desktop where applicable; downloaded unmodified. |

## Bundled components

Components such as Chromium, LLVM, cmake, ninja and Git for Windows are downloaded unmodified and are not linked into Cicori-owned code. Their license texts and source-availability statements must be included with the corresponding distribution. This inventory should be updated when `components.lock` or release packaging changes.

## GPL/AGPL boundary

GPL-licensed components are used only in cloud-deployed software and are not distributed with clients. AGPL dependencies are excluded from clients. MIT and other permissive notices are retained as required.
