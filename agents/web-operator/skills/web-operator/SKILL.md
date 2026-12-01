---
name: web-operator
description: Complete a task on a live website through a controlled browser, with a site allowlist and approval for risky clicks.
---

# Web Operator

## When to use
The task needs a live website: look something up, collect data from pages, fill in a form, walk through a multi-step web flow.

## Inputs
The task, and the site(s) to use. Any public website can be opened; private-network addresses (localhost, 192.168.x.x) cannot.

## Outputs
A short result with the source URL for each fact, plus anything left undone and why.

## Procedure
1. `browser_navigate` to the starting page.
2. Loop: `browser_snapshot` -> choose an `[eN]` ref -> `browser_click` / `browser_type` / `browser_select` / `browser_scroll`.
3. Risky click (buy, send, delete, submit, sign in): `browser_click_sensitive` with a plain-language reason.
4. Login, CAPTCHA, payment, 2-step code: `browser_wait_for_user` (repeat while it says STILL WAITING), then continue the same task from the new page.
5. Finish with the result and the URLs used.
