import Capacitor
import UIKit
import WebKit

class MainViewController: CAPBridgeViewController {
    private var loadingObservation: NSKeyValueObservation?
    private var lastBarFrame = CGRect.zero

    // Edge-swipe back fires `popstate`, which the client router already handles.
    override func capacitorDidLoad() {
        webView?.allowsBackForwardNavigationGestures = true

        #if compiler(>=6.4.1)
        if #available(iOS 27.1, *) {
            // A half-turn can move the bar without changing the window size.
            registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) {
                (self: Self, _) in self.view.setNeedsLayout()
            }
            // A reload (including an OTA update) replaces the JS document.
            loadingObservation = webView?.observe(\.isLoading) { [weak self] webView, _ in
                guard !webView.isLoading else { return }
                self?.lastBarFrame = .zero
                self?.view.setNeedsLayout()
            }
        }
        #endif
    }

    #if compiler(>=6.4.1)
    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard #available(iOS 27.1, *), let webView, !webView.isLoading else { return }
        let frame = sideBarFrame(in: webView)
        guard frame != lastBarFrame else { return }
        lastBarFrame = frame
        webView.callAsyncJavaScript("""
            window.timeHuddleSideBar = frame;
            window.dispatchEvent(new Event('timehuddle:sidebar'));
            """, arguments: ["frame": [
                "left": frame.minX, "top": frame.minY,
                "width": frame.width, "height": frame.height
            ]], in: nil, in: .page, completionHandler: nil)
    }

    @available(iOS 27.1, *)
    private func sideBarFrame(in view: UIView) -> CGRect {
        let edge: NSDirectionalRectEdge
        switch traitCollection.verticalBarEdge {
        case .leading: edge = .leading
        case .trailing: edge = .trailing
        default: return .zero
        }
        // Request a bar as wide as the clock button. UIKit accounts for the
        // status controls, camera and Live Activities along the chosen edge.
        let region = UIView.LayoutRegion.bar(onEdge: edge, extent: 56)
        let frame = view.bounds.inset(by: view.edgeInsets(for: region))
        // Only reuse space the web content already leaves vacant.
        let content = view.bounds.inset(by: view.safeAreaInsets)
        return frame.intersects(content) ? .zero : frame
    }
    #endif
}
