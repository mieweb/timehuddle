/**
 * Where the composer's next post goes (#866), as a menu: the conversation it
 * will land in, and every other one that takes posts now — the open workday,
 * workdays inside the team's window, team conversations and direct messages.
 * Picking one is explicit, so Huddle doesn't warn about it.
 */
import { faCheck } from '@fortawesome/free-solid-svg-icons';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { Dropdown, DropdownItem, DropdownLabel, DropdownSeparator } from '@mieweb/ui';
import { useState, type Ref } from 'react';

import type { HuddleConversation } from '@lib/api';

import { ComposerChipButton } from './ComposerChipButton';
import { DESTINATION_TEXT, postingEndsAt, shortDate, topicTitle } from './superChatFeed';

export function DestinationPicker({
  label,
  current,
  options,
  windowHours,
  openWorkdayId,
  disabled,
  onChoose,
  onOpen,
  triggerRef,
}: {
  /** What the chip says: "To: Team › Thu, Nov 12", or a prompt while nothing is chosen. */
  label: string;
  /** Where the post goes now; null when nothing is (yet). */
  current: HuddleConversation | null;
  /** Every conversation that takes posts, in the order to list them. */
  options: HuddleConversation[];
  windowHours: number;
  openWorkdayId: string | null;
  /** Nothing to pick yet, such as while the conversation's details load. */
  disabled?: boolean;
  onChoose: (conversationId: string) => void;
  /** Opens the conversation the post goes to. */
  onOpen?: () => void;
  /** The chip, so the page can move focus to it. */
  triggerRef?: Ref<HTMLButtonElement>;
}) {
  const [open, setOpen] = useState(false);

  const hint = (topic: HuddleConversation): string | null => {
    if (topic.id === openWorkdayId) return DESTINATION_TEXT.openWorkdayHint;
    const until = postingEndsAt(topic, windowHours);
    return until === null ? null : DESTINATION_TEXT.postsUntil(shortDate(until));
  };

  const item = (topic: HuddleConversation) => {
    const selected = topic.id === current?.id;
    const note = hint(topic);
    return (
      <DropdownItem
        key={topic.id}
        aria-current={selected ? 'true' : undefined}
        icon={selected ? <FontAwesomeIcon icon={faCheck} aria-hidden="true" /> : undefined}
        onClick={() => {
          setOpen(false);
          onChoose(topic.id);
        }}
      >
        {topicTitle(topic)}
        {note && <span className="ms-2 text-xs text-muted-foreground">{note}</span>}
      </DropdownItem>
    );
  };

  const group = (title: string, topics: HuddleConversation[]) =>
    topics.length > 0 && (
      <>
        <DropdownLabel>{title}</DropdownLabel>
        {topics.map(item)}
      </>
    );

  return (
    <Dropdown
      open={open}
      onOpenChange={setOpen}
      trigger={
        <ComposerChipButton
          ref={triggerRef}
          disabled={disabled}
          aria-label={current ? DESTINATION_TEXT.pickerLabel(label) : label}
        >
          {label}
        </ComposerChipButton>
      }
    >
      {group(
        DESTINATION_TEXT.groupWorkdays,
        options.filter((t) => t.kind === 'workday'),
      )}
      {group(
        DESTINATION_TEXT.groupConversations,
        options.filter((t) => t.kind === 'group'),
      )}
      {group(
        DESTINATION_TEXT.groupDirect,
        options.filter((t) => t.kind === 'direct'),
      )}
      {current && onOpen && (
        <>
          <DropdownSeparator />
          <DropdownItem
            onClick={() => {
              setOpen(false);
              onOpen();
            }}
          >
            {DESTINATION_TEXT.openIt(topicTitle(current))}
          </DropdownItem>
        </>
      )}
    </Dropdown>
  );
}
