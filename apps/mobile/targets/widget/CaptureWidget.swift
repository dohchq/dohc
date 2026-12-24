import SwiftUI
import WidgetKit

/// Opens a note ready to type, as the app icon's shortcut does. It shows nothing of the account or its work.
struct CaptureEntry: TimelineEntry {
  let date: Date
}

struct CaptureProvider: TimelineProvider {
  func placeholder(in context: Context) -> CaptureEntry { CaptureEntry(date: .now) }
  func getSnapshot(in context: Context, completion: @escaping (CaptureEntry) -> Void) { completion(CaptureEntry(date: .now)) }
  func getTimeline(in context: Context, completion: @escaping (Timeline<CaptureEntry>) -> Void) {
    completion(Timeline(entries: [CaptureEntry(date: .now)], policy: .never))
  }
}

struct CaptureWidgetView: View {
  @Environment(\.widgetFamily) private var family

  var body: some View {
    Group {
      if family == .accessoryCircular {
        ZStack {
          AccessoryWidgetBackground()
          Image(systemName: "square.and.pencil").font(.title2)
        }
      } else {
        VStack(alignment: .leading) {
          Image(systemName: "square.and.pencil").font(.title2).foregroundStyle(.secondary)
          Spacer()
          Text("Add to Incoming").font(.headline)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
      }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Add to Incoming")
    .widgetURL(URL(string: "dohc://capture"))
    .background()
  }
}

extension View {
  @ViewBuilder fileprivate func background() -> some View {
    if #available(iOS 17.0, *) {
      containerBackground(.background, for: .widget)
    } else {
      padding()
    }
  }
}

@main
struct CaptureWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "app.dohc.mobile.capture", provider: CaptureProvider()) { _ in CaptureWidgetView() }
      .configurationDisplayName("Add to Incoming")
      .description("Opens a note ready to type.")
      .supportedFamilies([.systemSmall, .accessoryCircular])
  }
}
