import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

// Restored: the stock shadcn helper, missing from the Python repo because its .gitignore ignores lib/.
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
