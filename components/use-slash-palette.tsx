'use client';

import {
  useEffect,
  useId,
  useRef,
  useState,
  type Dispatch,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from 'react';
import {
  filterSlashCommands,
  isExactSlashToken,
  mergeSlashCommands,
  slashCompletion,
  slashPaletteToken,
  type SlashCommand,
} from '@/lib/client/slash';
import { SlashCommandMenu } from './slash-command-menu';

export interface SlashPaletteControls {
  open: boolean;
  comboboxProps: {
    'aria-autocomplete': 'list';
    'aria-haspopup': 'listbox';
    'aria-controls'?: string;
    'aria-activedescendant'?: string;
  };
  handleKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  handleChange: () => void;
  handleFocus: () => void;
  handleBlur: (event: FocusEvent<HTMLTextAreaElement>) => void;
  node: ReactNode;
}

/**
 * Slash autocomplete state for the composer: while the first token is an
 * unfinished `/command`, a palette lists prefix matches above the composer.
 * Enter/Tab complete the highlighted row unless the token already names a
 * whole command, in which case Enter keeps its execute meaning. The /help
 * panel reuses the same menu in browse-all mode.
 */
export function useSlashPalette({
  value,
  onChange,
  textareaRef,
  helpOpen,
  onCloseHelp,
  customCommands = [],
}: {
  value: string;
  onChange: Dispatch<SetStateAction<string>>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  helpOpen: boolean;
  onCloseHelp: () => void;
  /** Custom commands for the composer's session workspace. */
  customCommands?: readonly SlashCommand[];
}): SlashPaletteControls {
  const [dismissed, setDismissed] = useState(false);
  const [selection, setSelection] = useState<{ token: string | null; index: number }>({
    token: null,
    index: 0,
  });
  const helpRef = useRef<HTMLDivElement>(null);
  const paletteRef = useRef<HTMLDivElement>(null);

  const token = slashPaletteToken(value);
  const commands = token ? filterSlashCommands(token, customCommands) : [];
  const open = token !== null && commands.length > 0 && !dismissed && !helpOpen;
  const activeIndex =
    selection.token === token && token ? Math.min(selection.index, commands.length - 1) : 0;
  const idBase = `${useId().replace(/[^A-Za-z0-9_-]/g, '')}-slash`;
  const activeCommand = commands[activeIndex];
  const comboboxProps = {
    'aria-autocomplete': 'list' as const,
    'aria-haspopup': 'listbox' as const,
    'aria-controls': `${idBase}-listbox`,
    'aria-activedescendant': open && activeCommand ? `${idBase}-${activeCommand.name}` : undefined,
  };

  const selectCommand = (command: SlashCommand) => {
    const completion = slashCompletion(command);
    onChange(completion);
    const element = textareaRef.current;
    // Focus before dismissing: the focus handler clears the dismissal, so
    // setting it first would let the refocus reopen the palette.
    if (element) {
      element.focus();
      requestAnimationFrame(() => element.setSelectionRange(completion.length, completion.length));
    }
    setDismissed(true);
  };

  const moveActive = (delta: number) => {
    if (!token || commands.length === 0) return;
    const next = (activeIndex + delta + commands.length) % commands.length;
    setSelection({ token, index: next });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    // IME composition owns these keydowns; never complete or navigate from them.
    if (!open || event.nativeEvent.isComposing) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveActive(event.key === 'ArrowDown' ? 1 : -1);
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      setDismissed(true);
      return true;
    }
    if (
      event.key === 'Tab' &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey
    ) {
      const command = commands[activeIndex];
      if (!command) return false;
      event.preventDefault();
      selectCommand(command);
      return true;
    }
    if (event.key === 'Enter' && !event.shiftKey && !isExactSlashToken(value, customCommands)) {
      const command = commands[activeIndex];
      if (!command) return false;
      event.preventDefault();
      selectCommand(command);
      return true;
    }
    return false;
  };

  // Pointer dismissal for the suggestions palette: targets inside the
  // palette or the textarea keep it (option clicks still complete), any
  // other control hides it first so its own dropdown opens uncovered.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (paletteRef.current?.contains(target)) return;
      if (textareaRef.current?.contains(target)) return;
      setDismissed(true);
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [open, textareaRef]);

  // Capture phase so Escape closes the help panel before bubble-phase
  // handlers (drawers, selects) see it; an open drawer still owns Escape.
  useEffect(() => {
    if (!helpOpen) return;
    const panel = helpRef.current;
    const onPointerDown = (event: PointerEvent) => {
      if (panel && !panel.contains(event.target as Node)) onCloseHelp();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (document.querySelector('div.fixed.inset-0 [role="dialog"]')) return;
      event.stopPropagation();
      onCloseHelp();
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [helpOpen, onCloseHelp]);

  // The suggestions listbox stays mounted (hidden while closed) so the
  // textarea aria-controls reference always resolves to a real element.
  const suggestionsNode = (
    <div ref={paletteRef} hidden={!open} className="absolute inset-x-3 bottom-full z-[60] mb-2">
      <SlashCommandMenu
        mode="suggestions"
        commands={commands}
        activeIndex={activeIndex}
        idPrefix={idBase}
        onHover={(index) => setSelection({ token, index })}
        onSelect={selectCommand}
      />
    </div>
  );
  const node = helpOpen ? (
    <>
      <div ref={helpRef} className="absolute inset-x-3 bottom-full z-[60] mb-2">
        <SlashCommandMenu
          mode="help"
          commands={mergeSlashCommands(customCommands)}
          onClose={onCloseHelp}
          onSelect={(command) => {
            selectCommand(command);
            onCloseHelp();
          }}
        />
      </div>
      {suggestionsNode}
    </>
  ) : (
    suggestionsNode
  );

  // Focus leaving the textarea for anywhere outside the palette dismisses
  // the suggestions (focus moving into the palette itself does not).
  const handleBlur = (event: FocusEvent<HTMLTextAreaElement>) => {
    const next = event.relatedTarget as Node | null;
    if (next && paletteRef.current?.contains(next)) return;
    setDismissed(true);
  };

  return {
    open,
    comboboxProps,
    handleKeyDown,
    handleChange: () => setDismissed(false),
    handleFocus: () => setDismissed(false),
    handleBlur,
    node,
  };
}
