import * as React from "react"
import { cn } from "@/lib/utils"

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'default' | 'destructive' | 'outline' | 'ghost' | 'cyber';
  size?: 'default' | 'sm' | 'lg' | 'icon';
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = "default", size = "default", ...props }, ref) => {
    return (
      <button
        ref={ref}
        className={cn(
          "inline-flex items-center justify-center whitespace-nowrap text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary disabled:pointer-events-none disabled:opacity-50",
          {
            "bg-primary text-primary-foreground hover:bg-primary/90 shadow-[0_0_10px_rgba(0,255,65,0.4)]": variant === "default",
            "bg-destructive text-destructive-foreground hover:bg-destructive/90 shadow-[0_0_10px_rgba(255,0,60,0.4)]": variant === "destructive",
            "border border-border bg-background hover:bg-secondary hover:text-primary": variant === "outline",
            "hover:bg-secondary hover:text-primary": variant === "ghost",
            "border border-primary text-primary bg-transparent hover:bg-primary hover:text-black hover:shadow-[0_0_15px_rgba(0,255,65,0.6)] uppercase tracking-widest": variant === "cyber",
            "h-9 px-4 py-2": size === "default",
            "h-8 rounded-none px-3 text-xs": size === "sm",
            "h-10 rounded-none px-8": size === "lg",
            "h-9 w-9": size === "icon",
          },
          className
        )}
        {...props}
      />
    )
  }
)
Button.displayName = "Button"

export { Button }
