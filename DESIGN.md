# Link Shelf design system

A quiet, content-first library for saving and finding pages. The authenticated view starts with the library, never a promotional hero.

## Landing page

- Show the product working. Anything that looks clickable must work: samples link to real pages, and their summaries open and can be searched. Label samples as samples.
- Set headings in the heavy, tight sans of the wordmark. Surfaces stay neutral; color comes from the sample covers.
- Write for people who keep links, not for developers: no code, raw addresses, file formats or monospace.
- It is static HTML and readable before Clerk loads.

## Interface

- Use warm off-white surfaces, charcoal text, restrained neutral accents and subtle borders. Dark mode uses warm charcoal surfaces and light neutral text.
- Use compact system typography, clear hierarchy and consistent spacing. The library uses a responsive grid with fixed-ratio previews.
- Prefer familiar controls, visible keyboard focus and clear loading, empty and error states. Reserve elevation for dialogs.
- One painted picture may sit beside the library heading. It is decoration: no border, shadow or hover, an empty `alt`, and it never pushes the links down.
- Keep navigation and actions concise; preserve all existing authentication, search, sharing, export and deletion flows.

## Accessibility

Aim for WCAG 2.2 AA.

- One palette per theme, defined once at the top of `global.css`. Dark looks the same whether it is chosen or comes from the system.
- Use `muted` for secondary text (at least 4.5:1) and `control` for field borders and selected states (at least 3:1). Do not dim text with other opacities. Measure new colors on every surface, in both themes.
- Keep a visible focus ring, and targets of at least 24px, or 44px on touch for main controls.
- Set font sizes in `rem`, and check pages at 320px wide and with text at 200%.
- Dialogs start on the safest useful control and return focus to where it was, or to the nearest card after a delete. Announce a result once.
