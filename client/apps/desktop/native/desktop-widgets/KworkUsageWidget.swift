import Darwin
import Foundation
import SwiftUI
import WidgetKit

private struct Usage: Codable {
  let updatedAt: Double
  let quotaPercent: Int?
  let todayTokens: Int?
}

private struct Entry: TimelineEntry {
  let date: Date
  let usage: Usage?
}

private struct Provider: TimelineProvider {
  func placeholder(in context: Context) -> Entry {
    Entry(date: Date(), usage: Usage(updatedAt: Date().timeIntervalSince1970, quotaPercent: 72, todayTokens: 4800))
  }

  func getSnapshot(in context: Context, completion: @escaping (Entry) -> Void) {
    completion(context.isPreview ? placeholder(in: context) : read())
  }

  func getTimeline(in context: Context, completion: @escaping (Timeline<Entry>) -> Void) {
    let entry = read()
    let next = entry.date.addingTimeInterval(15 * 60)
    let entries = entry.usage.map { usage in
      [entry, Entry(date: Date(timeIntervalSince1970: usage.updatedAt + 3600), usage: nil)]
    } ?? [entry]
    completion(Timeline(entries: entries, policy: .after(next)))
  }

  private func read() -> Entry {
    let now = Date()
    guard let relative = Bundle.main.object(forInfoDictionaryKey: "KworkWidgetDataPath") as? String,
          let home = getpwuid(getuid())?.pointee.pw_dir else { return Entry(date: now, usage: nil) }
    let file = URL(fileURLWithPath: String(cString: home)).appendingPathComponent(relative)
      .appendingPathComponent("usage.json")
    guard let data = try? Data(contentsOf: file),
          let value = try? JSONDecoder().decode(Usage.self, from: data),
          now.timeIntervalSince1970 - value.updatedAt < 3600 else { return Entry(date: now, usage: nil) }
    return Entry(date: now, usage: value)
  }
}

private var chinese: Bool { Locale.current.identifier.hasPrefix("zh") }

@main
struct KworkUsageWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "kwork-usage", provider: Provider()) { entry in
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 6) {
          Image("kwork").resizable().scaledToFit().frame(width: 20, height: 20)
          Text("Kwork").font(.headline)
        }
        if let usage = entry.usage {
          LabeledContent(chinese ? "额度剩余" : "Quota left", value: usage.quotaPercent.map { "\($0)%" } ?? "—")
          LabeledContent(chinese ? "今日 Token" : "Today's tokens", value: usage.todayTokens?.formatted() ?? "—")
        } else {
          Text(chinese ? "打开 Kwork 刷新用量" : "Open Kwork to refresh usage")
            .foregroundStyle(.secondary)
        }
      }
      .font(.footnote)
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      .containerBackground(.fill.tertiary, for: .widget)
    }
    .configurationDisplayName(chinese ? "Kwork 用量" : "Kwork Usage")
    .description(chinese ? "查看个人额度和今日用量。" : "See your personal quota and today's usage.")
    .supportedFamilies([.systemSmall, .systemMedium])
  }
}
