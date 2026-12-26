"use client";

import { popoverPosition } from "@/lib/popover";
import { useEffect, useId, useRef, useState } from "react";

type Option = { value: string; label: string };
export default function CustomSelect({ value, options, onChange, label, disabled = false, id, placeholder = "Select", invalid = false, describedBy, searchPlaceholder }: { value: string; options: Option[]; onChange: (value: string) => void; label: string; disabled?: boolean; id?: string; placeholder?: string; invalid?: boolean; describedBy?: string; searchPlaceholder?: string }) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const [position, setPosition] = useState<React.CSSProperties>({});
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase();
  const visible = term ? options.filter(option => option.value !== "" && option.label.toLowerCase().includes(term)) : options;
  const activeId = visible[active] ? `${controlId}-option-${active}` : undefined;
  const height = Math.min(options.length * 44 + 10 + (searchPlaceholder ? 52 : 0), 250);
  const search = useRef({ text: "", time: 0 });
  const selected = options.findIndex((option) => option.value === value);
  const choose = (index: number) => {
    if (!visible[index] || disabled) return;
    onChange(visible[index].value);
    setOpen(false);
    trigger.current?.focus();
  };
  const show = () => {
    if (trigger.current) setPosition(popoverPosition(trigger.current.getBoundingClientRect(), Math.max(trigger.current.offsetWidth, 120), height, window.innerWidth, window.innerHeight, trigger.current.closest('[role="dialog"]')?.getBoundingClientRect()));
    setQuery("");
    setActive(Math.max(selected, 0)); setOpen(true);
  };

  useEffect(() => {
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };

    const scroll = (event: Event) => {
      if ((event.target instanceof Node && root.current?.contains(event.target)) || !list.current || !trigger.current) return;
      // Keep the popover anchored while the dialog scrolls, including native
      // scrolling that brings the trigger into view before a pointer click.
      const bounds = trigger.current.getBoundingClientRect();
      const dialog = trigger.current.closest('[role="dialog"]')?.getBoundingClientRect();
      if (bounds.bottom < (dialog?.top ?? 0) || bounds.top > (dialog?.bottom ?? window.innerHeight)) setOpen(false);
      else setPosition(popoverPosition(bounds, Math.max(bounds.width, 120), height, window.innerWidth, window.innerHeight, dialog));
    };
    const resize = searchPlaceholder ? scroll : () => setOpen(false);
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", resize);
    document.addEventListener("scroll", scroll, true);
    return () => { document.removeEventListener("pointerdown", outside); window.removeEventListener("resize", resize); document.removeEventListener("scroll", scroll, true); };
  }, [height, searchPlaceholder]);
  useEffect(() => {
    if (open) {
      // The top layer escapes clipping and fixed-position containing blocks
      // while keeping the list inside its form/dialog for focus handling.
      list.current?.showPopover?.();
      (input.current ?? list.current)?.focus({ preventScroll: true });
    }
  }, [open]);
  useEffect(() => {
    const container = input.current ? results.current : list.current;
    const option = container?.querySelector('[data-active="true"]');
    if (!open || !container || !option) return;
    // Scroll only the options, so a long expense dialog stays in place.
    const bounds = container.getBoundingClientRect();
    const item = option.getBoundingClientRect();
    if (item.top < bounds.top) container.scrollTop += item.top - bounds.top;
    else if (item.bottom > bounds.bottom) container.scrollTop += item.bottom - bounds.bottom;
  }, [active, open, query]);

  const keyboard = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus(); return; }
    if (event.key === "Tab") { setOpen(false); return; }
    if (event.key === "Enter" || (!searchPlaceholder && event.key === " ")) { event.preventDefault(); choose(active); return; }
    if (!visible.length || (searchPlaceholder && !["ArrowDown", "ArrowUp"].includes(event.key))) return;
    let next = active;
    if (event.key === "ArrowDown") next = Math.min(active + 1, visible.length - 1);
    else if (event.key === "ArrowUp") next = Math.max(active - 1, 0);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = visible.length - 1;
    else if (event.key.length === 1) {
      const now = event.timeStamp;
      const term = (now - search.current.time < 700 ? search.current.text : "") + event.key.toLowerCase();
      search.current = { text: term, time: now };
      const match = options.findIndex((option) => option.label.toLowerCase().startsWith(term));
      if (match >= 0) next = match;
    } else return;
    event.preventDefault(); setActive(next);
  };

  const rows = open && visible.map((option, index) => <div key={option.value} id={`${controlId}-option-${index}`}
          role="option" aria-selected={value === option.value} data-active={index === active}
          className="select-option" onPointerMove={() => setActive(index)} onClick={() => choose(index)}>
          <span>{option.label}</span>{value === option.value && <span aria-hidden="true">✓</span>}
        </div>);

  return <div ref={root} className="custom-control" onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
    <button ref={trigger} id={controlId} type="button" className="input select-trigger" aria-label={label} aria-haspopup="listbox" aria-expanded={open} aria-controls={`${controlId}-list`} data-invalid={invalid || undefined} aria-describedby={describedBy} data-placeholder={selected < 0} disabled={disabled} onClick={() => open ? setOpen(false) : show()} onKeyDown={(event) => { if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) { event.preventDefault(); show(); } }}>
      <span className="truncate">{options[selected]?.label ?? placeholder}</span><svg className="select-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
    </button>
    {open && !searchPlaceholder && <div ref={list} id={`${controlId}-list`} className="select-options"
      popover="manual" style={position} role="listbox" tabIndex={0} aria-label={label}
      aria-activedescendant={activeId} onKeyDown={keyboard}>{rows}</div>}
    {open && searchPlaceholder && <div ref={list} className="select-options searchable"
      popover="manual" style={position} onKeyDown={keyboard}>
      <input ref={input} className="input" type="search" role="combobox"
        aria-label={searchPlaceholder} placeholder={searchPlaceholder} autoComplete="off" maxLength={100}
        aria-autocomplete="list" aria-expanded="true" aria-controls={`${controlId}-list`}
        aria-activedescendant={activeId} value={query}
        onChange={event => { setQuery(event.target.value); setActive(0); }} />
      <div ref={results} id={`${controlId}-list`} role="listbox" aria-label={label}
        onMouseDown={event => event.preventDefault()}>
        {rows}
      </div>
      {!visible.length && <p role="status" className="muted text-sm p-3">No matching categories</p>}
    </div>}
  </div>;
}
