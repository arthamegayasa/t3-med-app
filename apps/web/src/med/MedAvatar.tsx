/** T3 Med: initials beside the patient name in the directory and record. */
export function MedAvatar({
  name,
  large = false,
}: {
  readonly name: string;
  readonly large?: boolean;
}) {
  const initials = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word[0])
    .join("")
    .toUpperCase();
  return (
    <span
      aria-hidden
      className={
        "inline-flex shrink-0 items-center justify-center rounded-full bg-primary/15 font-semibold text-primary " +
        (large ? "size-14 text-xl" : "my-2 size-10 text-sm")
      }
    >
      {initials}
    </span>
  );
}
