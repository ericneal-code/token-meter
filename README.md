# Token meter for Claude Code

A compact meter that sits above the Claude Code prompt box and shows, at a glance, how much you're using:

- **Chat capacity**: how full the conversation's context window is, as a percentage and in tokens
- **Session**: tokens processed this session, subagents included
- **Speed**: tokens per minute, averaged over the last 5 minutes
- **Cost**: the session's estimated cost (a local estimate, not your bill)
- **5-hour and weekly limits**: how much of your plan's limits you've used, and when each resets

A colored bar runs along the bottom of the meter. It's green up to 50%, then blends to orange by 75% and to red at 100%.

It works in Claude Code: the desktop app's Code tab, the `claude` terminal app and VS Code. It doesn't appear in the regular Claude chat.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install token-meter --marketplace ericneal-code/token-meter
```

Answer `y` to add the marketplace, then press Enter to install it for your user.

From a shell:

```
claude plugin install token-meter --marketplace ericneal-code/token-meter
```

In the desktop app, where `/plugin` doesn't run: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `ericneal-code/token-meter`, then **Add plugin**.

The meter appears in sessions started after you install it.

## Use

- The meter has three sizes: just the bar, the tiles, and the tiles with more detail (input, output, cache reads and writes, requests, and the last turn).
- **+** (top right) always makes it one step bigger and **−** one step smaller. At the smallest size only **+** shows; at the largest only **−**.
- In the detail view:
  - **Bar shows** picks what the bar tracks: the 5-hour limit, the weekly limit or chat capacity.
  - **Thickness** sets the bar to thin, medium or thick.
  - **Colors** picks a palette: Traffic light, Claude, Color-blind safe, Monochrome or Custom. The bar blends smoothly from green through yellow to orange and red.
  - **Bar fills**: **Used** fills up as you use more; **Remaining** starts full and drains, like a fuel gauge.
  - **Position**: **Above prompt**, or **Side panel** to show the gauge in a panel beside the conversation, with the tiles stacked and a vertical bar on the outer edge. Closing the panel puts it back above the prompt.
  - **Arrange tiles** lets you reorder the top row. Click a tile to pick it up, then click **↓** where it should go. **Hide** removes a tile, **Reset** restores the default, and **Done** finishes.

  These choices are saved across sessions.
- Hover over the bar to see exactly what it measures (desktop app).
- `/tokens` hides or shows the meter. `/tokens reset` clears the session counts. `/tokens panel` switches between the band and the side panel.
- Custom colors: `/tokens colors #3FA46A #D97757 #D64545` (start, middle, end). Where the blend starts: `/tokens blend 50`.

You'll get a one-time notice when chat capacity or a usage limit passes 80%.

## Notes

- The usage limits only appear on a Claude subscription. On an API-key account, the bar tracks chat capacity.
- Session tokens and speed count from when the meter loads.
- Cost is the estimate Claude Code itself keeps. It isn't a bill, and plan usage isn't charged per token.

## Using Claude in the browser?

The same gauge is available for claude.ai chats in Chrome and Firefox: [Usage Gauge for Claude](https://github.com/ericneal-code/usage-gauge-for-claude).

## Uninstall

```
claude plugin uninstall token-meter
```

## License

MIT
