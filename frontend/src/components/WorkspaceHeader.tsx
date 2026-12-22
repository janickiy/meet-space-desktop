import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

export const HeaderActionsSlot = createContext<HTMLElement | null>(null);

export function WorkspaceHeaderActions({ children }: { children: ReactNode }) {
  const actions = useContext(HeaderActionsSlot);
  return actions ? createPortal(children, actions) : null;
}
