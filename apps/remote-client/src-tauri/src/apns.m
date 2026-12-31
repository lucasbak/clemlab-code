// The native half of the app's notifications (P2c, ADR-0041).
//
// A WKWebView has no Push API, so the app is notified by APNs: this file asks for the
// notification permission, registers for remote notifications, and hands the device token to
// Rust (`clemlab_apns_token`), which writes `<app config dir>/apns.json` and reloads the
// platform page — the page reads `window.__clemlabApns` and tells the platform.
//
// The token arrives on the application delegate, which Tauri (tao) already owns, so a proxy
// delegate is installed that forwards every message to the original and only answers the two
// remote-notification callbacks. The same object is the UNUserNotificationCenter delegate,
// which is where a tapped notification arrives: its payload carries `url`
// (`clemlabcode://machine/<id>`), handed to Rust to open in the window.
#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#if TARGET_OS_IPHONE
#import <UIKit/UIKit.h>
#else
#import <AppKit/AppKit.h>
#import <Security/Security.h>
#endif

// Implemented in Rust (src/lib.rs).
extern void clemlab_apns_token(const char *hex, const char *environment);
extern void clemlab_apns_failed(const char *reason);
extern void clemlab_apns_open_url(const char *url);

/// Which APNs host this install's token belongs to: the entitlement says so, and the platform
/// picks the host from what we report (`development` is the sandbox).
static NSString *clemlab_apns_environment(void) {
#if TARGET_OS_IPHONE
	// The iOS SDK has no SecTask, so the entitlement cannot be read here: the simulator only ever
	// gets sandbox tokens, and a device build is signed with a development profile while we have no
	// Apple Developer Program team.
#if TARGET_OS_SIMULATOR
	return @"sandbox";
#else
	return @"production";
#endif
#else
	NSString *environment = nil;
	SecTaskRef task = SecTaskCreateFromSelf(NULL);
	if (task != NULL) {
		CFTypeRef value = SecTaskCopyValueForEntitlement(task, CFSTR("aps-environment"), NULL);
		if (value != NULL) {
			if (CFGetTypeID(value) == CFStringGetTypeID()) {
				environment = [(__bridge NSString *)value copy];
			}
			CFRelease(value);
		}
		CFRelease(task);
	}
	return [environment isEqualToString:@"development"] ? @"sandbox" : @"production";
#endif
}

/// A device token is opaque bytes: lowercase hex is what the platform (and the page) accept.
static void clemlab_apns_report(NSData *token) {
	if (token.length == 0) {
		clemlab_apns_failed("APNs returned an empty device token");
		return;
	}
	const unsigned char *bytes = (const unsigned char *)token.bytes;
	NSMutableString *hex = [NSMutableString stringWithCapacity:token.length * 2];
	for (NSUInteger i = 0; i < token.length; i++) {
		[hex appendFormat:@"%02x", bytes[i]];
	}
	clemlab_apns_token(hex.UTF8String, clemlab_apns_environment().UTF8String);
}

#if TARGET_OS_IPHONE
@interface ClemlabApnsDelegate : NSObject <UIApplicationDelegate, UNUserNotificationCenterDelegate>
#else
@interface ClemlabApnsDelegate : NSObject <NSApplicationDelegate, UNUserNotificationCenterDelegate>
#endif
/// The application delegate Tauri installed; every message we do not answer goes there.
@property (nonatomic, strong) id original;
@end

@implementation ClemlabApnsDelegate

- (BOOL)respondsToSelector:(SEL)selector {
	return [super respondsToSelector:selector] || [self.original respondsToSelector:selector];
}

- (id)forwardingTargetForSelector:(SEL)selector {
	return [self.original respondsToSelector:selector] ? self.original : nil;
}

#if TARGET_OS_IPHONE
- (void)application:(UIApplication *)application didRegisterForRemoteNotificationsWithDeviceToken:(NSData *)deviceToken {
	clemlab_apns_report(deviceToken);
}

- (void)application:(UIApplication *)application didFailToRegisterForRemoteNotificationsWithError:(NSError *)error {
	clemlab_apns_failed(error.localizedDescription.UTF8String);
}
#else
- (void)application:(NSApplication *)application didRegisterForRemoteNotificationsWithDeviceToken:(NSData *)deviceToken {
	clemlab_apns_report(deviceToken);
}

- (void)application:(NSApplication *)application didFailToRegisterForRemoteNotificationsWithError:(NSError *)error {
	clemlab_apns_failed(error.localizedDescription.UTF8String);
}
#endif

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions options))completionHandler {
	// Show it while the app is in front: the point of the notification is that a task finished.
	// No @available here: the check compiles to a compiler-rt builtin the Rust link line does not
	// carry, and both platforms this app ships on (macOS 11+, iOS 15+) have these options.
	completionHandler(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList | UNNotificationPresentationOptionSound);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completionHandler {
	id url = response.notification.request.content.userInfo[@"url"];
	if ([url isKindOfClass:[NSString class]]) {
		clemlab_apns_open_url([(NSString *)url UTF8String]);
	}
	completionHandler();
}
@end

/// Called once from Rust (`setup`), in platform mode only. Idempotent.
void clemlab_apns_start(void) {
	static ClemlabApnsDelegate *delegate = nil;
	static dispatch_once_t once;
	dispatch_once(&once, ^{
		if ([NSBundle mainBundle].bundleIdentifier == nil) {
			// A bare binary (cargo run, not an .app): no bundle identity, so no notifications.
			clemlab_apns_failed("the app is not running from a bundle");
			return;
		}
		delegate = [[ClemlabApnsDelegate alloc] init];
#if TARGET_OS_IPHONE
		UIApplication *application = [UIApplication sharedApplication];
#else
		NSApplication *application = [NSApplication sharedApplication];
#endif
		delegate.original = application.delegate;
		application.delegate = delegate;
		UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
		center.delegate = delegate;
		[center requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge)
		                      completionHandler:^(BOOL granted, NSError *error) {
			dispatch_async(dispatch_get_main_queue(), ^{
				if (!granted) {
					clemlab_apns_failed(error != nil ? error.localizedDescription.UTF8String : "notifications were not allowed");
					return;
				}
				[application registerForRemoteNotifications];
			});
		}];
	});
}
