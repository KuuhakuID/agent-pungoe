import { useState } from "preact/hooks";

export type SkillCard = {
  name: string;
  description: string;
  bytes: number;
  enabled: boolean;
};

export function SkillBrowser({
  skills,
  onToggle,
}: {
  skills: SkillCard[];
  onToggle: (name: string, enabled: boolean) => void;
}) {
  const [cards, setCards] = useState(skills);
  if (!cards.length) return <p>No workspace or global skills found.</p>;
  return (
    <ul class="skill-cards">
      {cards.map((card) => (
        <li key={card.name}>
          <label>
            <input
              type="checkbox"
              checked={card.enabled}
              onChange={(event) => {
                const enabled = event.currentTarget.checked;
                onToggle(card.name, enabled);
                setCards((current) =>
                  current.map((item) => (item.name === card.name ? { ...item, enabled } : item)),
                );
              }}
            />
            <strong>{card.name}</strong>
            <small>{card.bytes.toLocaleString()} B</small>
          </label>
          {card.description && <p>{card.description}</p>}
        </li>
      ))}
    </ul>
  );
}
