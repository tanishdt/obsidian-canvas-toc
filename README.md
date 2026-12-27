# Notion TOC for Canvas

An Obsidian plugin that lists groups, cards, and headings in a Canvas outline. Select an item to glide to it, even when the zoom level stays the same. If your system prefers reduced motion, the plugin leaves same-zoom navigation to Obsidian.

## Latest release

[1.5.0](https://github.com/tanishdt/obsidian-canvas-toc/releases/tag/1.5.0)

The outline starts fully expanded. Click the chevron beside a parent heading, card, or group to fold or unfold its descendants; nested sections can each be folded independently. The new **expand/collapse all** icon immediately left of search switches between an entirely collapsed and entirely expanded outline. Collapse is a temporary viewing preference for the open Canvas (not the saved hide or order setting), and opening another Canvas starts expanded. Clicking the label still navigates to that entry.

Click the **search icon** left of the pencil beside **Contents** to find a visible group, card, or heading instantly. Type multiple words to narrow results; press **Enter** to jump to the first match, or **Escape** to clear and close search. Search finds matches inside collapsed branches too. Clear the query to restore the folded view. Search does not change saved outline ordering or visibility.

Click the **pencil** beside **Contents** to arrange or nest entries. The custom outline is saved per Canvas and never moves the cards themselves. [See the drag-and-drop controls](#customize-the-order-on-a-canvas).

In edit mode, use a row’s eye icon to jump to the card without closing the editor. Use the eye-off icon to hide the entry, or the restore icon on a hidden row to show it again; click **Done** to save. Reordering with the arrow buttons keeps the selected entry in view.

## Install with BRAT

In Obsidian, run **BRAT: Add a beta plugin for testing** and enter `tanishdt/obsidian-canvas-toc`. Select the latest release and enable **Notion TOC for Canvas**.

## Usage guide

[How to navigate large Canvas boards](https://tools.tanish.digital/blog/obsidian/obsidian-canvas-toc/navigate-large-canvas-boards/) explains how to use the outline to jump between cards on a busy board.

## Reuse and attribution

This plugin was created by [Tanish Vijay](https://tanish.digital/). For reuse you have permission for, credit Tanish Vijay and keep existing copyright notices. This note does not grant permission to reuse the code.

## Customize the order on a Canvas

1. Open the Canvas TOC and click the pencil beside **Contents**.
2. Drag an entry to the top or bottom edge of another entry to reorder it, or drop it in the middle to nest it underneath. Its children move with it. On touch, drag from the dotted handle. You can also select an entry and use the arrow buttons.
3. Click **Done** to save the layout for that Canvas, or **Cancel** to discard changes. **Reset to automatic** previews the original spatial order; click **Done** to save the reset.

This changes only the outline. It does not move Canvas cards, edit text, or require Markdown headings. Layouts are saved in the plugin's data for this vault.
