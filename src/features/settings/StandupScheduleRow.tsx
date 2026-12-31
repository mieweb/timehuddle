import {
  Alert,
  AlertDialog,
  Badge,
  Button,
  ButtonGroup,
  Checkbox,
  CheckboxGroup,
  DateInput,
  Input,
  ModalBody,
  ModalClose,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  Radio,
  RadioGroup,
  Select,
  Spinner,
  Text,
} from '@mieweb/ui';
import {
  localDate,
  parseMonthlyRule,
  parseRule,
  validateRule,
  type ScheduleRule,
} from '@timehuddle/standup-schedule';
import { AppModal } from '@ui/AppModal';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  ApiError,
  teamApi,
  type StandupScheduleChange,
  type StandupScheduleState,
} from '../../lib/api';
import { useRefresh } from '../../lib/RefreshContext';
import { STANDUP_SCHEDULE_STRINGS as S } from './settingsCopy';
import {
  DAILY,
  DAYS,
  WEEKDAYS,
  dayName,
  describeBounds,
  describeSchedule,
  formatStart,
  isoDate,
  monthChoices,
  pickerDate,
  previewStarts,
} from './standupSchedule';

function Preview({
  dates,
  timeZone,
  paused,
}: {
  dates: Date[];
  timeZone: string;
  paused: boolean;
}) {
  return (
    <div aria-live="polite" className="space-y-1">
      <Text size="sm" weight="medium">
        {paused ? S.whenResumed : S.next}
      </Text>
      {dates.length === 0 && (
        <Text variant="muted" size="sm">
          {S.noStarts}
        </Text>
      )}
      {dates.map((date) => (
        <Text key={date.toISOString()} size="sm" variant="muted">
          {formatStart(date, timeZone)}
        </Text>
      ))}
    </div>
  );
}

interface EditorProps {
  state: StandupScheduleState;
  now: Date;
  saving: boolean;
  error: string | null;
  onSave: (rule: ScheduleRule) => void;
  onClose: () => void;
}

function ScheduleEditor({ state, now, saving, error, onSave, onClose }: EditorProps) {
  const { schedule } = state;
  const original = schedule?.rrule ?? WEEKDAYS;
  const savedMonth = original.startsWith('FREQ=MONTHLY;') ? parseMonthlyRule(original) : null;
  const [preset, setPreset] = useState(() => {
    if (savedMonth) return savedMonth.interval === 3 ? 'quarterly' : 'monthly';
    return original === DAILY || original === WEEKDAYS ? original : 'selected';
  });
  const [days, setDays] = useState(() => parseRule(savedMonth ? WEEKDAYS : original).days);
  const [weeks, setWeeks] = useState(() =>
    savedMonth ? '1' : String(parseRule(original).interval),
  );
  // Selecting an option by position keeps the same kind of pattern (e.g.
  // nth weekday) as the admin changes the start date.
  const [monthOption, setMonthOption] = useState<number | null>(null);
  const [time, setTime] = useState(schedule?.time ?? '09:00');
  const [timeZone, setTimeZone] = useState(
    () => schedule?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const [startDate, setStartDate] = useState(() => schedule?.startDate ?? localDate(now, timeZone));
  const [endDate, setEndDate] = useState(schedule?.endDate ?? '');
  const [validStart, setValidStart] = useState(true);
  const [validEnd, setValidEnd] = useState(true);
  const zones = useMemo(() => {
    const list = Intl.supportedValuesOf?.('timeZone') ?? [];
    return Array.from(new Set(['UTC', timeZone, ...list]))
      .sort()
      .map((value) => ({ value, label: value }));
  }, [timeZone]);

  const selected = preset === 'selected';
  const interval = Number(weeks);
  const monthly = preset === 'monthly' || preset === 'quarterly';
  const choices = monthly && validStart && startDate ? monthChoices(startDate, savedMonth) : null;
  const pattern =
    choices &&
    ((monthOption !== null && choices.options[monthOption]) ||
      choices.current ||
      choices.options[0]);
  const rrule = pattern
    ? `FREQ=MONTHLY;${preset === 'quarterly' ? 'INTERVAL=3;' : ''}${pattern.value}`
    : selected
      ? `FREQ=WEEKLY;${interval === 1 ? '' : `INTERVAL=${interval};`}BYDAY=${days.join(',')}`
      : preset;
  const rule = { rrule, time, timeZone, startDate, ...(endDate && { endDate }) };

  function problem() {
    if (selected && !days.length) return S.emptyDays;
    if (selected && (!Number.isSafeInteger(interval) || interval < 1)) return S.invalidInterval;
    if (!validStart || !validEnd || !startDate) return S.validDates;
    if (endDate && endDate < startDate) return S.invalidDates;
    try {
      validateRule(rule);
      return null;
    } catch {
      return S.invalidSchedule;
    }
  }

  const invalid = problem();
  const title = schedule ? S.edit : S.set;
  const locale = navigator.language;
  return (
    <AppModal
      open
      size="lg"
      aria-label={title}
      labels={{ close: S.close }}
      onOpenChange={(open) => !open && !saving && onClose()}
    >
      <ModalHeader>
        <ModalTitle>{title}</ModalTitle>
        <ModalClose />
      </ModalHeader>
      <ModalBody>
        <div className="space-y-4 py-1">
          <RadioGroup
            label={S.repeats}
            value={preset}
            onValueChange={setPreset}
            orientation="horizontal"
            className="min-w-0 [&_[data-slot=radio-group-items]]:flex-wrap"
            disabled={saving}
          >
            <Radio value={DAILY} label={S.daily} />
            <Radio value={WEEKDAYS} label={S.weekdays} />
            <Radio value="selected" label={S.selected} />
            <Radio value="monthly" label={S.monthly} />
            <Radio value="quarterly" label={S.quarterly} />
          </RadioGroup>
          {selected && (
            <>
              <CheckboxGroup label={S.days}>
                <div className="grid grid-cols-4 gap-x-2 gap-y-3 sm:grid-cols-7">
                  {DAYS.map((day) => (
                    <Checkbox
                      key={day}
                      label={dayName(day)}
                      aria-label={dayName(day, 'long')}
                      checked={days.includes(day)}
                      disabled={saving}
                      onChange={(event) => {
                        const checked = event.target.checked;
                        setDays(DAYS.filter((d) => (d === day ? checked : days.includes(d))));
                      }}
                    />
                  ))}
                </div>
              </CheckboxGroup>
              <Input
                label={S.interval}
                type="number"
                min={1}
                step={1}
                value={weeks}
                disabled={saving}
                onChange={(event) => setWeeks(event.target.value)}
              />
            </>
          )}
          <div className="grid gap-4 sm:grid-cols-[1fr_2fr]">
            <DateInput
              label={S.startTime}
              inputType="time"
              value={time}
              timeFormat={
                Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hour12
                  ? '12-hour'
                  : '24-hour'
              }
              minuteStep={1}
              onChange={setTime}
              disabled={saving}
            />
            <Select
              label={S.timeZone}
              searchable
              searchPlaceholder={S.searchTimeZones}
              noResultsText={S.noTimeZones}
              value={timeZone}
              options={zones}
              onValueChange={setTimeZone}
              disabled={saving}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <DateInput
              label={S.startDate}
              showCalendar
              required
              locale={locale}
              value={pickerDate(startDate)}
              onChange={(value) => setStartDate(isoDate(value))}
              onValidityChange={setValidStart}
              disabled={saving}
            />
            <DateInput
              label={S.endDate}
              placeholder={S.noEnd}
              showCalendar
              locale={locale}
              value={pickerDate(endDate)}
              minDate={pickerDate(startDate)}
              onChange={(value) => setEndDate(isoDate(value))}
              onValidityChange={setValidEnd}
              disabled={saving}
            />
          </div>
          {choices && pattern && (
            <Select
              label={S.monthPattern}
              value={pattern.value}
              options={choices.options}
              onValueChange={(value) =>
                setMonthOption(choices.options.findIndex((item) => item.value === value))
              }
              helperText={[
                preset === 'quarterly' && S.quarterlyHint,
                S.monthHint,
                pattern.maySkip && S.skipMissing,
              ]
                .filter(Boolean)
                .join(' ')}
              disabled={saving}
            />
          )}
          {invalid ? (
            <Alert variant="warning">{invalid}</Alert>
          ) : (
            <Preview
              dates={previewStarts(rule, state, now)}
              timeZone={timeZone}
              paused={!!schedule?.paused}
            />
          )}
          {error && <Alert variant="danger">{error}</Alert>}
        </div>
      </ModalBody>
      <ModalFooter>
        <ButtonGroup>
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            {S.cancel}
          </Button>
          <Button isLoading={saving} disabled={!!invalid || saving} onClick={() => onSave(rule)}>
            {S.save}
          </Button>
        </ButtonGroup>
      </ModalFooter>
    </AppModal>
  );
}

/** Key by team so a previous team's draft or pending response never follows a team switch. */
export function StandupScheduleRow({ teamId }: { teamId: string }) {
  const [state, setState] = useState<StandupScheduleState | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const request = useRef(0);
  const [saving, setSaving] = useState(false);
  const [dialog, setDialog] = useState<{
    action: 'edit' | 'disable' | Date;
    revision: string | null;
  } | null>(null);
  const [now, setNow] = useState<Date | null>(null);

  function receive(response: StandupScheduleState) {
    setState(response);
    setNow(new Date(response.serverNow));
  }

  const load = useCallback(
    async (afterConflict = false) => {
      const id = ++request.current;
      try {
        const response = await teamApi.getStandupSchedule(teamId);
        if (id !== request.current) return;
        receive(response);
        setFailure(afterConflict ? S.conflict : null);
      } catch {
        if (id === request.current) setFailure(S.loadFailed);
      }
    },
    [teamId],
  );
  useRefresh(load, !saving);
  useEffect(() => {
    void load();
    return () => {
      request.current++;
    };
  }, [load]);

  // Keep long-lived previews current without trusting the device's wall clock.
  useEffect(() => {
    if (!state) return;
    const received = performance.now();
    const timer = setInterval(() => {
      setNow(new Date(Date.parse(state.serverNow) + performance.now() - received));
    }, 30_000);
    return () => clearInterval(timer);
  }, [state]);

  async function update(change: StandupScheduleChange) {
    if (saving) return;
    // A read begun before this write must not overwrite its response.
    request.current++;
    setSaving(true);
    setFailure(null);
    try {
      receive(await teamApi.updateStandupSchedule(teamId, change));
      setDialog(null);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'conflict') {
        setDialog(null);
        setState(null);
        await load(true);
      } else {
        if (dialog?.action !== 'edit') setDialog(null);
        setFailure(S.saveFailed);
      }
    } finally {
      setSaving(false);
    }
  }

  if (!state || !now) {
    if (failure !== S.loadFailed) return <Spinner size="sm" label={S.loading} />;
    return (
      <Alert variant="danger">
        {failure}
        <Button
          variant="link"
          size="sm"
          onClick={() => {
            setFailure(null);
            void load();
          }}
        >
          {S.retry}
        </Button>
      </Alert>
    );
  }

  const { schedule, canManage } = state;
  const revision = schedule?.revision ?? null;
  // Never apply an existing draft or confirmation to a newly fetched rule.
  if (dialog && (!canManage || dialog.revision !== revision)) {
    setDialog(null);
    setFailure(S.conflict);
  }
  const action = dialog?.action;
  const editing = action === 'edit';
  const confirm = editing ? null : action;
  const dates = schedule && !schedule.paused ? previewStarts(schedule, state, now) : [];
  const ended = schedule && !schedule.paused && !dates.length;
  return (
    <section className="team-setting-standup-schedule mb-6 space-y-3" aria-label={S.title}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1 basis-48">
          <div className="flex items-center gap-2">
            <Text size="sm" weight="medium">
              {S.title}
            </Text>
            <Badge
              size="sm"
              variant={!schedule || ended ? 'outline' : schedule.paused ? 'warning' : 'success'}
            >
              {!schedule ? S.off : ended ? S.ended : schedule.paused ? S.paused : S.active}
            </Badge>
          </div>
          <Text variant="muted" size="xs" className="break-words">
            {schedule ? describeSchedule(schedule) : S.description}
          </Text>
          {schedule && !canManage && (
            <Text variant="muted" size="xs">
              {describeBounds(schedule)}
            </Text>
          )}
        </div>
        {canManage && (
          <ButtonGroup>
            <Button
              size="sm"
              variant="outline"
              disabled={saving}
              onClick={() => {
                setFailure(null);
                setDialog({ action: 'edit', revision });
              }}
            >
              {schedule ? S.edit : S.set}
            </Button>
          </ButtonGroup>
        )}
      </div>
      {schedule && dates.length > 0 && (
        <Preview dates={dates} timeZone={schedule.timeZone} paused={false} />
      )}
      {schedule && canManage && (
        <ButtonGroup>
          {!ended && (
            <Button
              size="sm"
              variant="secondary"
              disabled={saving}
              onClick={() =>
                void update({ action: schedule.paused ? 'resume' : 'pause', revision })
              }
            >
              {schedule.paused ? S.resume : S.pause}
            </Button>
          )}
          {dates.length > 0 && (
            <Button
              size="sm"
              variant="outline"
              disabled={saving}
              onClick={() => setDialog({ action: dates[0], revision })}
            >
              {S.skip}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={() => setDialog({ action: 'disable', revision })}
          >
            {S.turnOff}
          </Button>
        </ButtonGroup>
      )}
      {failure && !editing && <Alert variant="danger">{failure}</Alert>}
      {editing && canManage && (
        <ScheduleEditor
          state={state}
          now={now}
          saving={saving}
          error={failure}
          onClose={() => {
            setDialog(null);
            setFailure(null);
          }}
          onSave={(rule) => void update({ action: 'save', rule, revision })}
        />
      )}
      {confirm && schedule && canManage && (
        <AlertDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          title={confirm === 'disable' ? S.turnOffTitle : S.skipTitle}
          description={
            confirm === 'disable'
              ? S.turnOffDescription
              : S.skipDescription(formatStart(confirm, schedule.timeZone))
          }
          variant={confirm === 'disable' ? 'destructive' : 'warning'}
          actionLabel={confirm === 'disable' ? S.turnOff : S.skip}
          cancelLabel={S.cancel}
          onAction={() =>
            update(
              confirm === 'disable'
                ? { action: 'disable', revision }
                : { action: 'skip', occurrence: confirm.toISOString(), revision },
            )
          }
        />
      )}
    </section>
  );
}
