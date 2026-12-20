/** A filter dropdown; `[value, label]` options, the first one meaning "any". */
export function FilterSelect(props: {
  name: string;
  label: string;
  value: string | undefined;
  options: readonly (readonly [string, string])[];
}) {
  const { name, label, value = '', options } = props;
  return (
    <select name={name} aria-label={label} class={value ? 'active' : undefined}>
      {options.map(([option, text]) => (
        <option value={option} selected={option === value}>
          {text}
        </option>
      ))}
    </select>
  );
}
