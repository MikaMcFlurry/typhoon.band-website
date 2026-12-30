// SHA-256 digest of the one-time setup token for the production mix review
// area. Only the digest is public; the 256-bit token itself is kept privately
// by the owner and is useless once setup has run (setup never overwrites an
// existing configuration). Same pattern as the demo-sync key.
export const SETUP_DIGEST = "c802505f3977b9eb22ede348eed4d162edafebd8015986df0c9f6638f92ea539";
