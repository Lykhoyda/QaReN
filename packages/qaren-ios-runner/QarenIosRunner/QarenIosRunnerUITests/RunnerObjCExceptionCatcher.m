#import "RunnerObjCExceptionCatcher.h"

@implementation RunnerObjCExceptionCatcher

+ (NSString * _Nullable)catchException:(NS_NOESCAPE dispatch_block_t)tryBlock {
  @try {
    tryBlock();
    return nil;
  } @catch (NSException *exception) {
    NSString *name = exception.name ?: @"NSException";
    NSString *reason = exception.reason ?: @"Unhandled XCTest exception";
    return [NSString stringWithFormat:@"%@: %@", name, reason];
  }
}

// A Swift defer does not run when XCTest unwinds through an Objective-C exception.
+ (BOOL)performAction:(NS_NOESCAPE BOOL (^)(void))action
           completion:(NS_NOESCAPE void (^)(BOOL))completion {
  BOOL ok = NO;
  @try {
    ok = action();
    return ok;
  } @finally {
    completion(ok);
  }
}

@end
