import { useState } from "react";
import { Link } from "lucide-react";

/** The saved page's own image, or a link icon when there is none or it does not load. */
const LinkPreview = ({
  image,
  lazy = false,
}: {
  image: string | null;
  lazy?: boolean;
}) => {
  const [failedImage, setFailedImage] = useState<string | null>(null);
  return (
    <figure className="link-preview">
      {image && image !== failedImage ? (
        <img
          className="h-full w-full object-cover"
          src={image}
          alt=""
          loading={lazy ? "lazy" : "eager"}
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailedImage(image)}
        />
      ) : (
        <Link
          className="h-8 w-8 text-base-content/25"
          strokeWidth={1.5}
          aria-hidden="true"
        />
      )}
    </figure>
  );
};

export default LinkPreview;
