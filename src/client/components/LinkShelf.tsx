import { useEffect, useRef, useState, type SubmitEvent } from "react";
import { useLinkShelf } from "./useLinkShelf";
import { Plus } from "lucide-react";
import EmptyShelf from "./EmptyShelf";
import LibraryPicture from "./LibraryPicture";
import LibrarySearch from "./LibrarySearch";
import LinkPreview from "./LinkPreview";

import LinkCarousel, { type LinkCard } from "./LinkCarousel";

const LinkShelf = ({
  getToken,
}: {
  getToken: () => Promise<string | null>;
}) => {
  const addDialog = useRef<HTMLDialogElement>(null);
  const floatingButton = useRef<HTMLButtonElement>(null);
  const urlInput = useRef<HTMLInputElement>(null);
  const deleteDialog = useRef<HTMLDialogElement>(null);
  const {
    items,
    shown,
    page,
    searchInput,
    setSearchInput,
    search,
    hasMore,
    loading,
    hasLoaded,
    showUpdating,
    listError,
    formError,
    setFormError,
    busy,
    save,
    remove,
    reload,
    changePage,
  } = useLinkShelf(getToken);
  const [url, setUrl] = useState("");
  const [selected, setSelected] = useState<LinkCard | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const library = useRef<HTMLElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const cancelDelete = useRef<HTMLButtonElement>(null);
  const deleted = useRef<{ id: number; index: number } | null>(null);
  const announced = useRef(shown);

  // A button loses focus while it is disabled. Give it back when the request fails.
  useEffect(() => {
    if (busy || !formError) return;
    const button = addDialog.current?.open ? saveButton : deleteButton;
    if (document.activeElement?.closest("dialog[open] :is(input, button)"))
      return;
    button.current?.focus();
  }, [busy, formError]);

  // The deleted card held the focus. Move it to the card that took its place.
  useEffect(() => {
    if (!deleted.current) return;
    const { id, index } = deleted.current;
    if (items.some((item) => item.id === id)) return;
    deleted.current = null;
    const links =
      library.current?.querySelectorAll<HTMLElement>(".link-card-title a");
    (
      links?.[Math.min(index, links.length - 1)] ?? floatingButton.current
    )?.focus();
  }, [items]);

  useEffect(() => {
    const last = announced.current;
    if (last.search === shown.search && last.page === shown.page) return;
    announced.current = shown;
    const count = `${items.length} ${items.length === 1 ? "link" : "links"}`;
    if (last.search === shown.search)
      setAnnouncement(`Page ${shown.page}, ${count}.`);
    else if (!shown.search) setAnnouncement("Showing all links.");
    else if (!items.length) setAnnouncement("No links found.");
    else setAnnouncement(hasMore ? `First ${count} found.` : `${count} found.`);
  }, [items, shown, hasMore]);

  useEffect(() => {
    const footer = document.querySelector<HTMLElement>(".site-footer");
    const button = floatingButton.current;
    if (!footer || !button) return;

    const updatePosition = () => {
      const footerOverlap =
        window.innerHeight - footer.getBoundingClientRect().top + 16;
      button.style.setProperty(
        "--footer-offset",
        `${Math.max(0, footerOverlap)}px`,
      );
    };
    updatePosition();
    window.addEventListener("scroll", updatePosition, { passive: true });
    window.addEventListener("resize", updatePosition);
    const observer = new ResizeObserver(updatePosition);
    observer.observe(footer);
    return () => {
      window.removeEventListener("scroll", updatePosition);
      window.removeEventListener("resize", updatePosition);
      observer.disconnect();
    };
  }, []);

  const add = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (await save(url)) {
      setUrl("");
      addDialog.current?.close();
      setAnnouncement("Link saved.");
    }
  };

  const confirmRemove = async () => {
    if (!selected) return;
    const index = items.findIndex((item) => item.id === selected.id);
    if (await remove(selected.id)) {
      deleted.current = { id: selected.id, index };
      deleteDialog.current?.close();
      setAnnouncement(`Deleted “${selected.title}”.`);
      setSelected(null);
    }
  };

  const openAddDialog = () => {
    setAnnouncement("");
    setFormError("");
    addDialog.current?.showModal();
    urlInput.current?.focus();
  };

  return (
    <>
      <section ref={library} className="library" aria-label="Saved links">
        <p className="sr-only" role="status">
          {announcement}
        </p>
        <div className="library-heading">
          <div className="library-title">
            <p className="library-path">Your library</p>
            <h1>All links</h1>
            <p className="library-subtitle">Your saved pages, in one place.</p>
          </div>
          <LibraryPicture />
        </div>
        <button
          type="button"
          ref={floatingButton}
          className="btn btn-primary library-add-floating"
          onClick={openAddDialog}
        >
          <Plus size={18} aria-hidden="true" />
          <span className="library-add-floating-label">Save a new link</span>
        </button>
        <div className="library-toolbar">
          <LibrarySearch value={searchInput} onChange={setSearchInput} />
        </div>
        {hasLoaded && (
          <div className="min-h-6 text-sm text-muted">
            {showUpdating ? "Updating links…" : ""}
          </div>
        )}
        {listError && (
          <div role="alert" className="mb-3">
            <p>{listError}</p>
            <button className="btn btn-sm mt-2" type="button" onClick={reload}>
              Retry
            </button>
          </div>
        )}
        {loading && !hasLoaded ? (
          <div role="status" aria-label="Loading links" className="link-grid">
            {Array.from({ length: 4 }, (_, index) => (
              <div key={index} aria-hidden="true" className="link-card">
                <div className="skeleton aspect-video w-full rounded-none" />
                <div className="card-body gap-3">
                  <div className="skeleton h-4 w-28" />
                  <div className="skeleton h-6 w-48" />
                  <div className="skeleton h-4 w-full" />
                  <div className="skeleton h-4 w-3/4" />
                  <div className="flex justify-end gap-2 mt-4">
                    <div className="skeleton h-8 w-20" />
                    <div className="skeleton h-8 w-20" />
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : !hasLoaded ? null : items.length === 0 && search ? (
          <p className="py-10 text-center text-muted">
            No links found. Try a different search.
          </p>
        ) : items.length === 0 ? (
          <EmptyShelf />
        ) : (
          <LinkCarousel
            items={items}
            onDelete={(item) => {
              setSelected(item);
              setFormError("");
              deleteDialog.current?.showModal();
              cancelDelete.current?.focus();
            }}
          />
        )}
        {hasLoaded && (page > 1 || hasMore) && (
          <div className="flex justify-center items-center gap-4 mt-4">
            <button
              type="button"
              className="btn btn-sm"
              disabled={loading || !!listError || page === 1}
              onClick={() => changePage(page - 1)}
            >
              Previous
            </button>
            <span>Page {page}</span>
            <button
              type="button"
              className="btn btn-sm"
              disabled={loading || !!listError || !hasMore}
              onClick={() => changePage(page + 1)}
            >
              Next
            </button>
          </div>
        )}
      </section>
      <dialog
        ref={addDialog}
        className="modal add-link-dialog"
        aria-labelledby="add-link-title"
        onCancel={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <div className="modal-box">
          <img
            className="add-link-image"
            src="/illustrations/shelf.webp"
            width={1040}
            height={341}
            alt=""
            decoding="async"
            fetchPriority="low"
          />
          <h2 id="add-link-title" className="text-xl font-bold">
            Save a new link
          </h2>
          <form onSubmit={add}>
            <label className="form-control block mt-4" htmlFor="link-url">
              Link
            </label>
            <input
              ref={urlInput}
              id="link-url"
              className="input input-bordered w-full mt-2"
              type="url"
              aria-invalid={Boolean(formError)}
              aria-describedby={formError ? "add-link-error" : undefined}
              required
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://example.com"
            />
            {formError && (
              <p id="add-link-error" className="text-error mt-3" role="alert">
                {formError}
              </p>
            )}
            <div className="modal-action">
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => addDialog.current?.close()}
              >
                Cancel
              </button>
              <button
                ref={saveButton}
                type="submit"
                className="btn btn-primary"
                disabled={busy}
              >
                {busy ? "Saving…" : "Save link"}
              </button>
            </div>
          </form>
        </div>
      </dialog>
      <dialog
        ref={deleteDialog}
        className="modal"
        aria-labelledby="delete-link-title"
        aria-describedby="delete-link-page"
        onCancel={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <div className="modal-box">
          <h2 id="delete-link-title" className="text-xl font-bold">
            Delete link?
          </h2>
          <p className="mt-2">It will be removed from your library.</p>
          <div id="delete-link-page" className="delete-link-page">
            {selected && (
              <>
                <LinkPreview image={selected.image} />
                <div>
                  <p className="delete-link-title">{selected.title}</p>
                  <p>{selected.host}</p>
                </div>
              </>
            )}
          </div>
          {formError && (
            <p className="text-error mt-3" role="alert">
              {formError}
            </p>
          )}
          <div className="modal-action">
            <button
              ref={cancelDelete}
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => deleteDialog.current?.close()}
            >
              Cancel
            </button>
            <button
              ref={deleteButton}
              type="button"
              className="btn btn-error"
              disabled={busy}
              onClick={confirmRemove}
            >
              {busy ? "Deleting…" : "Delete"}
            </button>
          </div>
        </div>
      </dialog>
    </>
  );
};

export default LinkShelf;
