import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { TrackerSession } from "@/lib/sessionManager";
import { LaunchCard } from "../LaunchCard";

function session(id: string, pinned = false): TrackerSession {
  return {
    id,
    name: id,
    createdAt: 1,
    lastAccessedAt: 1,
    settings: {},
    pinned,
  };
}

function renderCard(sessions: TrackerSession[], onClearSessions = vi.fn()) {
  render(
    <TooltipProvider>
      <LaunchCard
        sessionName=""
        setSessionName={vi.fn()}
        spriteName="link"
        selectedPresetId={null}
        sessions={sessions}
        sessionsLoaded
        canCreateSession
        onLaunch={vi.fn()}
        onDeleteSession={vi.fn()}
        onClearSessions={onClearSessions}
        onTogglePin={vi.fn()}
        onRestoreFile={vi.fn()}
      />
    </TooltipProvider>,
  );
  return onClearSessions;
}

describe("LaunchCard clear sessions", () => {
  it("warns that clearing is irreversible and only clears after confirmation", () => {
    const onClearSessions = renderCard([session("regular"), session("pinned", true)]);

    fireEvent.click(screen.getByRole("button", { name: "Clear Sessions" }));

    expect(onClearSessions).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText(/irreversible/i)).toBeInTheDocument();

    const dialogButtons = screen.getAllByRole("button", { name: "Clear Sessions" });
    fireEvent.click(dialogButtons[dialogButtons.length - 1]);

    expect(onClearSessions).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes without clearing when cancelled", () => {
    const onClearSessions = renderCard([session("regular"), session("pinned", true)]);

    fireEvent.click(screen.getByRole("button", { name: "Clear Sessions" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(onClearSessions).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("disables clearing when every session is pinned", () => {
    renderCard([session("pinned", true)]);

    expect(screen.getByRole("button", { name: "Clear Sessions" })).toBeDisabled();
  });
});
