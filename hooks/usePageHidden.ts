"use client";

/**
 * How long a page stays hidden before it lets go of the long-lived streams it can
 * reopen (#1283): the selected session's idle event stream and the file watch. A
 * quick tab switch tears nothing down.
 */
export const HIDDEN_PAGE_GRACE_MS = 30_000;
