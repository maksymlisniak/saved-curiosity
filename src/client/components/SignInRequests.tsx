import { useEffect } from "react";
import { useClerk } from "@clerk/react";

/** Opens sign-in for SignInButton.astro, including a click made before Clerk was ready. */
const SignInRequests = () => {
  const { openSignIn } = useClerk();
  useEffect(() => {
    const root = document.documentElement;
    const open = () => {
      delete root.dataset.signIn;
      openSignIn();
    };
    if (root.dataset.signIn === "requested") open();
    window.addEventListener("sign-in-requested", open);
    return () => window.removeEventListener("sign-in-requested", open);
  }, [openSignIn]);
  return null;
};

export default SignInRequests;
