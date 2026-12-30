import LinkItem from "../LinkItem";
import type { SampleLink } from "./samples";

/** The library's own card, filled with a sample. It has no Delete button. */
const SampleCard = ({
  sample,
  lazy,
}: {
  sample: SampleLink;
  lazy?: boolean;
}) => (
  <LinkItem
    title={sample.title}
    url={sample.url}
    host={sample.host}
    description={sample.description}
    image={sample.image}
    aiSummary={sample.summary}
    aiKeyPoints={sample.keyPoints}
    readingMinutes={sample.readingMinutes}
    tags={sample.tags}
    summaryLabel="Example summary"
    headingLevel={3}
    lazy={lazy}
  />
);

export default SampleCard;
