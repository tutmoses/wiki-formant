// sidebar.ts — the framework-free half of the collapsible wiki rail.
//
// Separate from `react.tsx` because that file carries `'use client'`, which
// makes every one of its exports a client reference — and `sidebarBootScript`
// has to be callable from a server component to reach the document head.

/** The attribute the boot script and the hook both write to `<html>`. */
export const SIDEBAR_ATTRIBUTE = 'data-sidebar';
/** Where the reader's choice is remembered, in `localStorage`. @internal */
export const SIDEBAR_KEY = 'wiki:sidebar';
/** Below this width (px) the rail defaults to closed; `base.css` lays it out at the same edge. @internal */
export const SIDEBAR_BREAKPOINT = 1024;

/**
 * A blocking inline script for the document head, so the rail's first paint
 * already matches what the reader last chose.
 *
 * Server rendering cannot see `localStorage`, so a remembered-closed rail would
 * otherwise paint open and then animate shut on every single load. This is the
 * same trick a theme switcher uses for exactly the same reason. Stamp it with
 * `dangerouslySetInnerHTML` in `<head>`, and style against
 * `html[data-sidebar='closed']` rather than against the React class alone.
 *
 * It is wrapped in try/catch because a browser with site data blocked throws on
 * the read, and a rail that cannot remember is much better than a page that
 * dies before it paints.
 */
export function sidebarBootScript(): string {
  return (
    `(function(){try{var v=localStorage.getItem(${JSON.stringify(SIDEBAR_KEY)});` +
    `var o=v===null?!window.matchMedia("(max-width: ${SIDEBAR_BREAKPOINT - 1}px)").matches:v==="1";` +
    `document.documentElement.setAttribute(${JSON.stringify(SIDEBAR_ATTRIBUTE)},o?"open":"closed");}catch(e){}})()`
  );
}
