import { vi } from "vitest";

// Freshness checks compare page dates with the current date. Fix the clock so that the
// fixtures (dated 2026) give the same result in every year. Only Date is faked: timers stay
// real, because fetch timeouts and the HTTP server tests need them.
vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-01T12:00:00Z") });
