import { ClerkProvider, Show, UserButton, useAuth } from "@clerk/react";
import LinkShelf from "./LinkShelf";
import SignInRequests from "./SignInRequests";
import { createPortal } from "react-dom";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Download, Monitor, Moon, Sun } from "lucide-react";
import { useTheme } from "./useTheme";
import ExportData from "./ExportData";

const publishableKey = import.meta.env.PUBLIC_CLERK_PUBLISHABLE_KEY;

const AuthenticatedShelf = () => {
  const { getToken, userId } = useAuth();
  return <LinkShelf key={userId} getToken={getToken} />;
};

const AuthContent = () => {
  const { isLoaded, isSignedIn, getToken } = useAuth();
  const { theme, changeTheme } = useTheme();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (isLoaded) return;
    const timer = setTimeout(() => setSlow(true), 15000);
    return () => clearTimeout(timer);
  }, [isLoaded]);
  // The page guesses this from a cookie before Clerk loads. This is the answer.
  const wasSignedOut = useRef(false);
  useLayoutEffect(() => {
    if (!isLoaded) return;
    document.documentElement.dataset.session = isSignedIn
      ? "signed-in"
      : "signed-out";
    document.getElementById("user-menu-placeholder")?.remove();
    if (isSignedIn && wasSignedOut.current) window.scrollTo(0, 0);
    wasSignedOut.current = !isSignedIn;
  }, [isLoaded, isSignedIn]);
  if (!isLoaded)
    return (
      <>
        <div
          className="session-loading"
          role="status"
          aria-label="Loading Saved Curiosity"
        >
          <div className="library" aria-hidden="true" />
        </div>
        {slow && (
          <div className="session-slow" role="alert">
            <p>
              Sign-in is taking longer than expected. Check your connection and
              try reloading.
            </p>
            <button
              className="btn btn-sm mt-2"
              type="button"
              onClick={() => window.location.reload()}
            >
              Reload
            </button>
          </div>
        )}
      </>
    );
  return (
    <>
      {document.getElementById("user-menu") &&
        createPortal(
          <Show when="signed-in">
            <UserButton
              appearance={{
                elements: {
                  userButtonPopoverCard: "shelf-account-card",
                  userButtonPopoverMain: "shelf-account-main",
                  userButtonPopoverActions: "shelf-account-actions",
                  userButtonPopoverActionButton: "shelf-account-action",
                  userButtonPopoverActionButtonIcon: "shelf-account-icon",
                  userButtonPopoverFooter: "shelf-account-footer",
                  userPreview: "shelf-account-user",
                  userPreviewMainIdentifier: "shelf-account-name",
                  userPreviewSecondaryIdentifier: "shelf-account-email",
                  userButtonTrigger: "shelf-account-trigger",
                },
              }}
            >
              <UserButton.MenuItems>
                <UserButton.Action
                  label={`Light theme${theme === "light" ? " ✓" : ""}`}
                  labelIcon={<Sun size={18} />}
                  onClick={() => changeTheme("light")}
                />
                <UserButton.Action
                  label={`Dark theme${theme === "dark" ? " ✓" : ""}`}
                  labelIcon={<Moon size={18} />}
                  onClick={() => changeTheme("dark")}
                />
                <UserButton.Action
                  label={`System theme${theme === "system" ? " ✓" : ""}`}
                  labelIcon={<Monitor size={18} />}
                  onClick={() => changeTheme("system")}
                />
              </UserButton.MenuItems>
              <UserButton.UserProfilePage
                label="Export data"
                url="export-data"
                labelIcon={<Download size={18} />}
              >
                <ExportData getToken={getToken} />
              </UserButton.UserProfilePage>
            </UserButton>
          </Show>,
          document.getElementById("user-menu")!,
        )}
      <Show when="signed-in">
        <AuthenticatedShelf />
      </Show>
      <Show when="signed-out">
        <SignInRequests />
      </Show>
    </>
  );
};

const App = () => {
  if (!publishableKey) {
    return (
      <p role="alert" className="p-5">
        Clerk is not configured. Set PUBLIC_CLERK_PUBLISHABLE_KEY.
      </p>
    );
  }

  return (
    <ClerkProvider
      publishableKey={publishableKey}
      appearance={{
        variables: {
          colorBackground: "var(--color-base-100)",
          colorForeground: "var(--color-base-content)",
          colorPrimary: "var(--color-primary)",
          colorDanger: "var(--color-error)",
        },
      }}
    >
      <AuthContent />
    </ClerkProvider>
  );
};

export default App;
