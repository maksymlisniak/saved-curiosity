/** Decoration beside the library heading. Its space is set in CSS, so nothing moves when it loads. */
const LibraryPicture = () => (
  <picture className="library-picture">
    <source
      media="(min-width: 641px)"
      srcSet="/illustrations/reading-corner.webp"
    />
    <img
      src="/illustrations/reading-corner-small.webp"
      alt=""
      decoding="async"
    />
  </picture>
);

export default LibraryPicture;
