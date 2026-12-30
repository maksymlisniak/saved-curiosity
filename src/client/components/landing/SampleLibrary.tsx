import { useRef, useState } from "react";
import SampleCard from "./SampleCard";
import { librarySamples, searchSamples } from "./samples";

// Each word is in a summary or key point, not in the page's title.
const suggestions = ["meeting", "copper", "fridge"];

const SampleLibrary = () => {
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const results = searchSamples(librarySamples, query);

  return (
    <section className="sample-library" aria-labelledby="sample-library-title">
      <div className="sample-toolbar">
        <div>
          <h2 id="sample-library-title">Sample library</h2>
          <p>
            Four real pages you can open. The summaries are written as examples,
            and the covers are illustrations.
          </p>
        </div>
        <div className="sample-search" role="search">
          <label htmlFor="search-samples" className="sr-only">
            Search the sample library
          </label>
          <input
            ref={input}
            id="search-samples"
            type="search"
            className="input input-bordered w-full"
            maxLength={200}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search the sample…"
          />
          <div className="sample-suggestions">
            <span>Try</span>
            {suggestions.map((word) => (
              <button key={word} type="button" onClick={() => setQuery(word)}>
                {word}
              </button>
            ))}
          </div>
        </div>
      </div>
      <p className="sr-only" role="status">
        {query.trim()
          ? `${results.length} of ${librarySamples.length} sample pages found.`
          : ""}
      </p>
      <div className="sample-results">
        {results.length > 0 ? (
          <div className="link-grid">
            {results.map((sample) => (
              <SampleCard key={sample.id} sample={sample} />
            ))}
          </div>
        ) : (
          <div className="sample-empty">
            <p>None of the sample pages mention “{query.trim()}”.</p>
            <button
              type="button"
              onClick={() => {
                setQuery("");
                input.current?.focus();
              }}
            >
              Show all four
            </button>
          </div>
        )}
      </div>
    </section>
  );
};

export default SampleLibrary;
