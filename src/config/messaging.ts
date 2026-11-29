/**
 * Build-time switch for direct messaging (Phase 1). Off unless the build sets
 * VITE_MESSAGING_ENABLED=true. With it off, no Messages UI renders and no
 * messaging listeners start. Sending is separately gated on the server by
 * messagingControl/v1.
 */
export const messagingEnabled = import.meta.env?.VITE_MESSAGING_ENABLED === 'true';
