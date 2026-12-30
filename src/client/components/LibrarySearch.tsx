import { useEffect, useRef } from "react";
import { Search } from "lucide-react";

const isMac = () => /Mac|iPhone|iPad/.test(navigator.userAgent);

const isShortcut = (event: KeyboardEvent, mac: boolean) =>
  // On a non-Latin keyboard layout the K key types another letter.
  (event.key.toLowerCase() === "k" ||
    (event.code === "KeyK" && /[^\p{ASCII}]/u.test(event.key))) &&
  event.metaKey === mac &&
  event.ctrlKey === !mac &&
  !event.shiftKey &&
  !event.altKey;

/** Our own dialogs, and Clerk's account menu and windows. */
const dialogIsOpen = () =>
  document.querySelector(
    'dialog[open], [role="dialog"], [aria-modal="true"]',
  ) !== null;

const LibrarySearch = ({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) => {
  const input = useRef<HTMLInputElement>(null);
  // The library is never rendered on the server, so the platform is known here.
  const mac = isMac();

  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if (!isShortcut(event, mac) || dialogIsOpen()) return;
      event.preventDefault();
      input.current?.focus();
      input.current?.select();
    };
    document.addEventListener("keydown", focusSearch);
    return () => document.removeEventListener("keydown", focusSearch);
  }, [mac]);

  return (
    <div className="library-search" role="search">
      <label htmlFor="search-links" className="sr-only">
        Search saved links
      </label>
      <Search size={20} aria-hidden="true" />
      <input
        ref={input}
        id="search-links"
        type="search"
        className="input input-bordered"
        maxLength={200}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder="Search your links…"
        aria-keyshortcuts={mac ? "Meta+K" : "Control+K"}
      />
      {!value && <kbd aria-hidden="true">{mac ? "⌘K" : "Ctrl K"}</kbd>}
    </div>
  );
};

export default LibrarySearch;
