export type SampleLink = {
  id: string;
  url: string;
  title: string;
  host: string;
  description: string | null;
  /** Our own illustration, not the page's preview image. 960 by 540. */
  image: string;
  /** Written by hand from the page. */
  summary: string;
  keyPoints: string[];
  readingMinutes: number;
  tags: string[];
};

// Titles and facts were checked against the live pages on 2026-12-30.
export const librarySamples: SampleLink[] = [
  {
    id: "watch",
    url: "https://ciechanow.ski/mechanical-watch/",
    title: "Mechanical Watch – Bartosz Ciechanowski",
    host: "ciechanow.ski",
    description: "Interactive article explaining how a mechanical watch works.",
    image: "/samples/watch.webp",
    summary:
      "Builds a watch movement piece by piece in 3D models you can drag. A wound spring stores the energy, gears pass it on, and an escapement releases it in small, even steps.",
    keyPoints: [
      "A mechanical watch runs without batteries or electronics.",
      "The mainspring stores the energy that drives the hands.",
      "The balance wheel and its spring keep the time.",
      "Synthetic rubies are used where parts rub, because they are hard and create little friction.",
    ],
    readingMinutes: 42,
    tags: ["Engineering", "Watchmaking", "Interactive"],
  },
  {
    id: "schedule",
    url: "https://paulgraham.com/makersschedule.html",
    title: "Maker's Schedule, Manager's Schedule",
    host: "paulgraham.com",
    description: null,
    image: "/samples/schedule.webp",
    summary:
      "Managers divide the day into hours; people who write or program need half a day at a time. That is why one meeting can cost a maker a whole afternoon.",
    keyPoints: [
      "On a manager's schedule, a meeting only needs an open slot.",
      "On a maker's schedule, it splits the afternoon into two pieces too small for hard work.",
      "Problems arise when the two schedules meet.",
      "Office hours at the end of the day let the author meet founders without interrupting work.",
    ],
    readingMinutes: 6,
    tags: ["Productivity", "Work", "Essay"],
  },
  {
    id: "record",
    url: "https://science.nasa.gov/mission/voyager/voyager-golden-record-overview/",
    title: "Golden Record Overview - NASA Science",
    host: "science.nasa.gov",
    description:
      "Launched in 1977, both Voyager spacecraft carried a unique 'time capsule' along with them.",
    image: "/samples/record.webp",
    summary:
      "Voyager 1 and 2 each carry a 12-inch gold-plated copper disk of sounds and images from Earth, meant for anyone who might find it in interstellar space.",
    keyPoints: [
      "It holds images, natural sounds, music, and greetings in 55 languages.",
      "The cover explains how to play it and how to find Earth.",
      "Pioneer 10 and 11 carried simpler metal plaques before it.",
    ],
    readingMinutes: 1,
    tags: ["Space", "History", "Voyager"],
  },
  {
    id: "bread",
    url: "https://www.kingarthurbaking.com/recipes/no-knead-crusty-white-bread-recipe",
    title: "No-Knead Crusty White Bread",
    host: "kingarthurbaking.com",
    description:
      "The most basic of all no-knead crusty bread recipes, this is a wonderful way to get into yeast-bread baking.",
    image: "/samples/bread.webp",
    summary:
      "Stir a sticky dough together, let it rise for two hours, then keep it in the fridge for up to about a week. Cut off a piece whenever you want a fresh loaf.",
    keyPoints: [
      "The longer the dough stays in the fridge, the tangier it gets.",
      "Let the shaped loaf rest for about an hour before baking.",
      "Bake at 450°F for 25 to 35 minutes, with hot water in a pan below for steam.",
      "Up to half of the flour can be whole wheat, with a little extra water.",
    ],
    readingMinutes: 7,
    tags: ["Baking", "Recipe", "Bread"],
  },
];

export const savedPageSample: SampleLink = {
  id: "ocean",
  url: "https://oceanservice.noaa.gov/facts/light_travel.html",
  title: "How far does light travel in the ocean?",
  host: "oceanservice.noaa.gov",
  description: null,
  image: "/samples/ocean.webp",
  summary:
    "Sunlight can reach about 1,000 meters down, but there is rarely any significant light below 200. Those two depths divide the ocean into three zones.",
  keyPoints: [
    "The sunlight zone is the upper 200 meters.",
    "In the twilight zone there is too little light for photosynthesis.",
    "Below 1,000 meters, the ocean is completely dark.",
  ],
  readingMinutes: 3,
  tags: ["Ocean", "Light", "Science"],
};

export const searchSample: SampleLink = {
  id: "path",
  url: "https://en.wikipedia.org/wiki/Desire_path",
  title: "Desire path - Wikipedia",
  host: "en.wikipedia.org",
  description: null,
  image: "/samples/path.webp",
  summary:
    "A trail worn into the ground by people or animals taking a shortcut where the built path is longer or missing. Some planners wait to see where these trails form, then pave them.",
  keyPoints: [],
  readingMinutes: 11,
  tags: ["Urban planning", "Design", "Walking"],
};

const words = (text: string) =>
  text.toLocaleLowerCase("en").match(/[\p{L}\p{N}]+/gu) ?? [];

/** Same rule as the library's search: every word must match, or start, a word in the saved details. */
export function searchSamples(samples: SampleLink[], query: string) {
  if (!query.trim()) return samples;
  const wanted = words(query);
  if (!wanted.length) return [];
  return samples.filter((sample) => {
    const saved = words(
      [
        sample.title,
        sample.host,
        sample.url,
        sample.description ?? "",
        sample.summary,
        ...sample.keyPoints,
        ...sample.tags,
      ].join(" "),
    );
    return wanted.every((word) => saved.some((item) => item.startsWith(word)));
  });
}
