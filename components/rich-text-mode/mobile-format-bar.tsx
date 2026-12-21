"use client";

import type { Editor } from "@tiptap/core";
import { useEditorState } from "@tiptap/react";
import {
  Bold,
  Code,
  Heading2,
  Italic,
  Keyboard,
  Link,
  List,
  ListTodo,
  Plus,
  Quote,
  SquareCode,
  Strikethrough,
} from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { TableActions } from "./format-bar";
import { isCoarsePointer } from "./input-modality";
import { LinkField } from "./link-field";
import type { SlashMenuStore } from "./slash-menu";
import { ToolbarButton } from "./toolbar-button";

/**
 * Keeps `bar` on top of the software keyboard. The keyboard shrinks the visual
 * viewport; on iOS the layout viewport (which `position: fixed` follows) keeps
 * its height, so the bar is lifted by the difference, and marked
 * `data-keyboard="up"`: the keyboard covers the home indicator, so the bar
 * drops the bottom inset it otherwise keeps clear and rests on the keyboard.
 */
function useAboveKeyboard(visible: boolean, room: FormatBarRoom): RefObject<HTMLDivElement | null> {
  const bar = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!visible || !viewport) return;
    const place = () => {
      const covered = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
      room.keyboard(covered);
      if (!bar.current) return;
      bar.current.style.transform = covered > 0 ? `translateY(${-covered}px)` : "";
      bar.current.dataset.keyboard = covered > 0 ? "up" : "down";
    };
    place();
    viewport.addEventListener("resize", place);
    viewport.addEventListener("scroll", place);
    return () => {
      viewport.removeEventListener("resize", place);
      viewport.removeEventListener("scroll", place);
      room.keyboard(0);
    };
  }, [visible, room]);
  return bar;
}

/**
 * Room for what the formatting bar covers: the bar, whose height changes with
 * the bottom inset, and the keyboard under it where the keyboard leaves the
 * layout viewport as it was (iOS).
 *
 * - As the editor's `scrollMargin` and `scrollThreshold`: `top` above the
 *   caret, and below it `top` more than all the bar covers, measured each
 *   time the editor scrolls the caret into view.
 * - On the editor's content (`attachContent`): bottom padding for the keyboard
 *   while it is up, so the end of a long note can still scroll clear of it.
 */
export class FormatBarRoom {
  readonly left = 0;
  readonly right = 0;
  private bar: HTMLElement | null = null;
  private content: HTMLElement | null = null;

  constructor(readonly top: number) {}

  get bottom(): number {
    const barTop = this.bar?.getBoundingClientRect().top;
    return this.top + (barTop === undefined ? 0 : Math.max(0, window.innerHeight - barTop));
  }

  /** Called with the bar's element as it shows, and `null` as it goes. */
  attach(bar: HTMLElement | null) {
    this.bar = bar;
  }

  /** Called with the editor content's element, which already leaves room for the bar itself. */
  attachContent(content: HTMLElement | null) {
    this.content = content;
  }

  /** How much of the layout viewport the keyboard covers now. */
  keyboard(covered: number) {
    this.content?.style.setProperty("--keyboard-cover", `${covered}px`);
  }
}

interface MobileFormatBarProps {
  editor: Editor;
  /** Told where the bar is, so the editor keeps the caret clear of it. */
  room: FormatBarRoom;
  slashMenu: SlashMenuStore;
  linking: boolean;
  setLinking: (linking: boolean) => void;
}

/** The formatting bar for touch screens, shown above the keyboard while the note has focus. */
export function MobileFormatBar({ editor, room, slashMenu, linking, setLinking }: MobileFormatBarProps) {
  const [visible, setVisible] = useState(false);
  const barRef = useAboveKeyboard(visible, room);
  const state = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive("bold"),
      italic: e.isActive("italic"),
      strike: e.isActive("strike"),
      code: e.isActive("code"),
      link: e.isActive("link"),
      heading: e.isActive("heading"),
      bulletList: e.isActive("bulletList"),
      taskList: e.isActive("taskList"),
      quote: e.isActive("blockquote"),
      codeBlock: e.isActive("codeBlock"),
      table: e.isActive("table"),
    }),
  });

  useEffect(() => {
    if (!isCoarsePointer()) return;
    const show = () => setVisible(true);
    // Focus moving into the bar (its link field) keeps it open.
    const hide = () =>
      requestAnimationFrame(() => setVisible(editor.isFocused || !!barRef.current?.contains(document.activeElement)));
    editor.on("focus", show);
    editor.on("blur", hide);
    if (editor.isFocused) requestAnimationFrame(show);
    return () => {
      editor.off("focus", show);
      editor.off("blur", hide);
    };
  }, [editor, barRef]);

  if (!visible) return null;

  const toggle = (command: (chain: ReturnType<Editor["chain"]>) => ReturnType<Editor["chain"]>) => () => command(editor.chain().focus()).run();

  return createPortal(
    <div
      ref={(element) => {
        barRef.current = element;
        room.attach(element);
      }}
      role="toolbar"
      aria-label="Formatting"
      className="fixed inset-x-0 bottom-0 z-40 border-t bg-popover pb-safe px-safe will-change-transform data-[keyboard=up]:pb-0"
    >
      <div className="flex items-center gap-1 overflow-x-auto overscroll-x-contain px-2 py-1 [scrollbar-width:none]">
        {linking ? (
          <LinkField editor={editor} size="touch" onDone={() => setLinking(false)} />
        ) : (
          <>
            {state.table ? (
              <TableActions editor={editor} size="touch" />
            ) : (
              <ToolbarButton icon={Plus} label="Insert block" size="touch" onClick={() => slashMenu.openFromPointer(editor)} />
            )}
            <ToolbarButton icon={Bold} label="Bold" size="touch" active={state.bold} onClick={toggle((c) => c.toggleBold())} />
            <ToolbarButton icon={Italic} label="Italic" size="touch" active={state.italic} onClick={toggle((c) => c.toggleItalic())} />
            <ToolbarButton
              icon={Strikethrough}
              label="Strikethrough"
              size="touch"
              active={state.strike}
              onClick={toggle((c) => c.toggleStrike())}
            />
            <ToolbarButton icon={Code} label="Code" size="touch" active={state.code} onClick={toggle((c) => c.toggleCode())} />
            <ToolbarButton icon={Link} label="Link" size="touch" active={state.link} onClick={() => setLinking(true)} />
            {!state.table && (
              <>
                <ToolbarButton
                  icon={Heading2}
                  label="Heading"
                  size="touch"
                  active={state.heading}
                  onClick={toggle((c) => c.toggleHeading({ level: 2 }))}
                />
                <ToolbarButton
                  icon={List}
                  label="Bulleted list"
                  size="touch"
                  active={state.bulletList}
                  onClick={toggle((c) => c.toggleBulletList())}
                />
                <ToolbarButton
                  icon={ListTodo}
                  label="Task list"
                  size="touch"
                  active={state.taskList}
                  onClick={toggle((c) => c.toggleTaskList())}
                />
                <ToolbarButton icon={Quote} label="Quote" size="touch" active={state.quote} onClick={toggle((c) => c.toggleBlockquote())} />
                <ToolbarButton
                  icon={SquareCode}
                  label="Code block"
                  size="touch"
                  active={state.codeBlock}
                  onClick={toggle((c) => c.toggleCodeBlock())}
                />
              </>
            )}
            <ToolbarButton icon={Keyboard} label="Hide keyboard" size="touch" className="ml-auto" onClick={() => editor.commands.blur()} />
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
