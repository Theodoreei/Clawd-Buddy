// clawd-eventkit: a tiny command-line helper that lets Clawd read and add Apple Calendar events
// and Reminders through EventKit (so repeating events and iCloud lists work).
//
//   clawd-eventkit <command> '<json>'
//
// Commands: status, calendars, events {from,to}, add-event {title,start,end,allDay,location,notes,calendar},
//           reminders {includeCompleted}, add-reminder {title,due,dueHasTime,notes,list}, complete-reminder {id}
// Dates go in and out as milliseconds since 1970. Output is always one JSON object on stdout.
import EventKit
import Foundation

let store = EKEventStore()

func emit(_ obj: [String: Any]) -> Never {
  let data = (try? JSONSerialization.data(withJSONObject: obj, options: [])) ?? Data("{\"error\":\"json\"}".utf8)
  FileHandle.standardOutput.write(data)
  exit(0)
}

func fail(_ msg: String) -> Never { emit(["error": msg]) }

func ms(_ d: Date?) -> Any { d.map { Int64($0.timeIntervalSince1970 * 1000) } ?? NSNull() }
func date(_ v: Any?) -> Date? { (v as? NSNumber).map { Date(timeIntervalSince1970: $0.doubleValue / 1000) } }
func clip(_ s: String?, _ n: Int) -> String { guard let s = s else { return "" }; return s.count > n ? String(s.prefix(n)) + "…" : s }

func statusName(_ type: EKEntityType) -> String {
  switch EKEventStore.authorizationStatus(for: type) {
  case .notDetermined: return "not-asked"
  case .denied, .restricted: return "denied"
  case .writeOnly: return "write-only"
  default: return "allowed"
  }
}

// Asks macOS for access the first time; afterwards just reports the answer.
func ensureAccess(_ type: EKEntityType) {
  let name = type == .event ? "Calendars" : "Reminders"
  let status = statusName(type)
  if status == "allowed" { return }
  if status == "not-asked" {
    let sem = DispatchSemaphore(value: 0)
    var granted = false
    let done: (Bool, Error?) -> Void = { ok, _ in granted = ok; sem.signal() }
    if #available(macOS 14.0, *) {
      if type == .event { store.requestFullAccessToEvents(completion: done) } else { store.requestFullAccessToReminders(completion: done) }
    } else {
      store.requestAccess(to: type, completion: done)
    }
    sem.wait()
    if granted { return }
  }
  fail("Clawd isn't allowed to use \(name). Turn on Clawd Buddy in System Settings › Privacy & Security › \(name).")
}

let args = CommandLine.arguments
guard args.count >= 2 else { fail("usage: clawd-eventkit <command> [json]") }
let cmd = args[1]
var input: [String: Any] = [:]
if args.count >= 3, let d = args[2].data(using: .utf8), let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
  input = obj
}

switch cmd {
case "status":
  emit(["calendar": statusName(.event), "reminders": statusName(.reminder)])

case "request":
  let type: EKEntityType = (input["what"] as? String) == "reminders" ? .reminder : .event
  ensureAccess(type)
  emit(["ok": true])

case "calendars":
  ensureAccess(.event)
  let list = store.calendars(for: .event).map { c -> [String: Any] in
    ["id": c.calendarIdentifier, "title": c.title, "writable": c.allowsContentModifications, "source": c.source.title]
  }
  emit(["calendars": list])

case "events":
  ensureAccess(.event)
  let from = date(input["from"]) ?? Date()
  let to = date(input["to"]) ?? from.addingTimeInterval(7 * 86400)
  let pred = store.predicateForEvents(withStart: from, end: to, calendars: nil)
  let events = store.events(matching: pred).sorted { $0.startDate < $1.startDate }.prefix(200).map { e -> [String: Any] in
    [
      "id": e.calendarItemIdentifier + "@" + String(Int64(e.startDate.timeIntervalSince1970)),
      "title": e.title ?? "(no title)",
      "start": ms(e.startDate), "end": ms(e.endDate), "allDay": e.isAllDay,
      "location": e.location ?? "", "notes": clip(e.notes, 300),
      "calendar": e.calendar.title,
    ]
  }
  emit(["events": Array(events)])

case "add-event":
  ensureAccess(.event)
  guard let title = input["title"] as? String, let start = date(input["start"]) else { fail("title and start are needed") }
  let allDay = (input["allDay"] as? Bool) ?? false
  let e = EKEvent(eventStore: store)
  e.title = title
  e.startDate = start
  e.endDate = date(input["end"]) ?? start.addingTimeInterval(allDay ? 86400 : 3600)
  e.isAllDay = allDay
  if let l = input["location"] as? String, !l.isEmpty { e.location = l }
  if let n = input["notes"] as? String, !n.isEmpty { e.notes = n }
  let wanted = (input["calendar"] as? String)?.lowercased()
  let writable = store.calendars(for: .event).filter { $0.allowsContentModifications }
  if let w = wanted, let c = writable.first(where: { $0.title.lowercased() == w }) { e.calendar = c }
  else if let c = store.defaultCalendarForNewEvents { e.calendar = c }
  else if let c = writable.first { e.calendar = c }
  else { fail("There's no calendar Clawd can add to.") }
  if !allDay { e.addAlarm(EKAlarm(relativeOffset: -10 * 60)) }
  do { try store.save(e, span: .thisEvent, commit: true) } catch { fail("Couldn't save the event: \(error.localizedDescription)") }
  emit(["ok": true, "calendar": e.calendar.title])

case "reminders":
  ensureAccess(.reminder)
  let includeCompleted = (input["includeCompleted"] as? Bool) ?? false
  let pred = includeCompleted
    ? store.predicateForReminders(in: nil)
    : store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: nil)
  let sem = DispatchSemaphore(value: 0)
  var found: [EKReminder] = []
  store.fetchReminders(matching: pred) { r in found = r ?? []; sem.signal() }
  sem.wait()
  let cal = Calendar.current
  let list = found.prefix(300).map { r -> [String: Any] in
    let comps = r.dueDateComponents
    let due = comps.flatMap { cal.date(from: $0) }
    return [
      "id": r.calendarItemIdentifier, "title": r.title ?? "(no title)",
      "due": ms(due), "dueHasTime": comps?.hour != nil,
      "notes": clip(r.notes, 300), "list": r.calendar.title,
      "completed": r.isCompleted, "priority": r.priority,
    ]
  }
  emit(["reminders": Array(list)])

case "add-reminder":
  ensureAccess(.reminder)
  guard let title = input["title"] as? String else { fail("title is needed") }
  let r = EKReminder(eventStore: store)
  r.title = title
  if let n = input["notes"] as? String, !n.isEmpty { r.notes = n }
  if let due = date(input["due"]) {
    let hasTime = (input["dueHasTime"] as? Bool) ?? true
    let units: Set<Calendar.Component> = hasTime ? [.year, .month, .day, .hour, .minute] : [.year, .month, .day]
    r.dueDateComponents = Calendar.current.dateComponents(units, from: due)
    if hasTime { r.addAlarm(EKAlarm(absoluteDate: due)) }
  }
  let wanted = (input["list"] as? String)?.lowercased()
  let lists = store.calendars(for: .reminder).filter { $0.allowsContentModifications }
  if let w = wanted, let c = lists.first(where: { $0.title.lowercased() == w }) { r.calendar = c }
  else if let c = store.defaultCalendarForNewReminders() { r.calendar = c }
  else if let c = lists.first { r.calendar = c }
  else { fail("There's no Reminders list Clawd can add to.") }
  do { try store.save(r, commit: true) } catch { fail("Couldn't save the reminder: \(error.localizedDescription)") }
  emit(["ok": true, "id": r.calendarItemIdentifier, "list": r.calendar.title])

case "complete-reminder":
  ensureAccess(.reminder)
  guard let id = input["id"] as? String, let r = store.calendarItem(withIdentifier: id) as? EKReminder else { fail("No reminder with that id.") }
  r.isCompleted = true
  do { try store.save(r, commit: true) } catch { fail("Couldn't update the reminder: \(error.localizedDescription)") }
  emit(["ok": true, "title": r.title ?? ""])

default:
  fail("unknown command \(cmd)")
}
