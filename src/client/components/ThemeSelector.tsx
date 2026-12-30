import { Monitor, Moon, Sun } from "lucide-react";

import { useTheme } from "./useTheme";

const ThemeSelector = () => {
  const { theme, changeTheme } = useTheme();

  return (
    <div
      role="group"
      aria-label="Theme"
      className="flex shrink-0 items-center rounded-full bg-base-200 p-1"
    >
      {(
        [
          ["light", "Light theme", Sun],
          ["dark", "Dark theme", Moon],
          ["system", "System theme", Monitor],
        ] as const
      ).map(([value, label, Icon]) => (
        <button
          key={value}
          type="button"
          aria-label={label}
          aria-pressed={theme === value}
          onClick={() => changeTheme(value)}
          className={`btn btn-circle btn-ghost btn-sm relative after:absolute after:-inset-y-1.5 after:inset-x-0 ${theme === value ? "theme-chosen shadow-sm" : "text-muted"}`}
        >
          <Icon aria-hidden="true" size={16} />
        </button>
      ))}
    </div>
  );
};

export default ThemeSelector;
