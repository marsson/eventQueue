/**
 * @description End-to-end tests for the Book demo: REST inbound into
 * Queue__c, and Book__c insert -> outbound callout to the Heroku Book
 * Management System (mocked).
 */
@IsTest
private class BookDemoTest {

    private static Queue__c eventFor(String eventName) {
        return [
            SELECT Id, Status__c, InternalId__c, StatusMessage__c
            FROM Queue__c
            WHERE EventName__c = :eventName
            ORDER BY CreatedDate DESC
            LIMIT 1
        ];
    }

    @IsTest
    static void inboundBookIsQueuedAndCreated() {
        Book vo = new Book();
        vo.name = 'Inbound Book';
        vo.author = 'Ada Lovelace';
        vo.releaseDate = Date.newInstance(1999, 1, 1);
        vo.externalId = 'BMS-TEST-IN';

        Test.startTest();
        BookRestController.newBook(vo);
        Test.stopTest();

        Book__c created = [SELECT Id, Name, Author__c, ExternalId__c FROM Book__c WHERE ExternalId__c = 'BMS-TEST-IN'];
        Assert.areEqual('Inbound Book', created.Name);

        Queue__c evt = eventFor(EventType.BOOK_INBOUND_SERVICE.name());
        Assert.areNotEqual(EventQueueStatusType.ERROR.name(), evt.Status__c, 'Status message: ' + evt.StatusMessage__c);
        Assert.areEqual(created.Id, evt.InternalId__c);

        // Books arriving from BMS already carry an ExternalId: no outbound echo.
        Assert.areEqual(0, [SELECT COUNT() FROM Queue__c WHERE EventName__c = :EventType.BOOK_OUTBOUND_SERVICE.name()]);
    }

    @IsTest
    static void newBookIsSentToBmsAndExternalIdWrittenBack() {
        Test.startTest();
        Book__c book = new Book__c(Name = 'Outbound Book', Author__c = 'Grace Hopper');
        insert book;

        Book response = new BookTransformer().transformToVO(book);
        response.externalId = 'BMS-TEST-OUT';
        Test.setMock(HttpCalloutMock.class, new HttpMock(JSON.serialize(response), true));
        Test.stopTest();

        Assert.areEqual('BMS-TEST-OUT', [SELECT ExternalId__c FROM Book__c WHERE Id = :book.Id].ExternalId__c);
        Queue__c evt = eventFor(EventType.BOOK_OUTBOUND_SERVICE.name());
        Assert.areNotEqual(EventQueueStatusType.ERROR.name(), evt.Status__c, 'Status message: ' + evt.StatusMessage__c);
    }

    @IsTest
    static void bmsRejectionMarksEventAsError() {
        Test.startTest();
        Book__c book = new Book__c(Name = 'REJECT me', Author__c = 'Alan Turing');
        insert book;
        Test.setMock(HttpCalloutMock.class, new HttpMock('{"error":"Validation failed"}', false));
        Test.stopTest();

        Assert.isNull([SELECT ExternalId__c FROM Book__c WHERE Id = :book.Id].ExternalId__c);
        Assert.areEqual(EventQueueStatusType.ERROR.name(), eventFor(EventType.BOOK_OUTBOUND_SERVICE.name()).Status__c);
    }
}
